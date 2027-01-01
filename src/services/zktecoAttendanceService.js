"use strict";

const { execFile } = require("child_process");
const net = require("net");
const { v4: uuidv4 } = require("uuid");
const { Op } = require("sequelize");
const db = require("../models");
const { withDevice } = require("./zktecoClient");

function pad(value) {
  return String(value).padStart(2, "0");
}

function toDateOnly(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function toTimeOnly(date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function hoursBetween(date, startTime, endTime) {
  const start = new Date(`${date}T${startTime}`);
  const end = new Date(`${date}T${endTime}`);
  return Math.max(0, (end - start) / (1000 * 60 * 60));
}

function normalizePin(value) {
  return String(value || "")
    .replace(/\0/g, "")
    .trim();
}

function employeeNumberKey(value) {
  const matches = String(value || "").match(/\d+/g);
  if (!matches || !matches.length) return "";
  return matches[matches.length - 1];
}

async function findEmployee(facilityId, deviceUserId) {
  const pin = normalizePin(deviceUserId);
  if (!pin) return null;

  const employee = await db.employees.findOne({
    where: {
      facilityId,
      [Op.or]: [{ employeeId: pin }, { id: pin }],
    },
  });
  if (employee) return employee;

  if (!/^\d+$/.test(pin)) return null;

  const employees = await db.employees.findAll({
    where: { facilityId },
  });

  const empMatch = employees.find((row) => {
    const employeeId = String(row.employeeId || "").toUpperCase();
    return employeeId === `EMP-${pin}` || employeeNumberKey(employeeId) === pin && employeeId.startsWith("EMP-");
  });
  if (empMatch) return empMatch;

  const numberMatches = employees.filter(
    (row) => employeeNumberKey(row.employeeId) === pin,
  );
  if (numberMatches.length === 1) return numberMatches[0];

  return null;
}

const CLOCK_OUT_GAP_MS = 60 * 1000;

function dayBounds(date) {
  return {
    start: new Date(`${date}T00:00:00`),
    end: new Date(`${date}T23:59:59.999`),
  };
}

function reconcileDayPunches(punches) {
  const ordered = [...punches].sort(
    (a, b) => new Date(a.punchTime) - new Date(b.punchTime),
  );
  if (!ordered.length) {
    return { clockInPunch: null, clockOutPunch: null, punches: [] };
  }

  const clockInPunch = ordered[0];
  const lastPunch = ordered[ordered.length - 1];
  const clockOutPunch =
    lastPunch.id !== clockInPunch.id &&
    new Date(lastPunch.punchTime).getTime() -
      new Date(clockInPunch.punchTime).getTime() >=
      CLOCK_OUT_GAP_MS
      ? lastPunch
      : null;

  return { clockInPunch, clockOutPunch, punches: ordered };
}

async function rebuildEmployeeDayAttendance({
  facilityId,
  employee,
  date,
  createdBy,
}) {
  const { start, end } = dayBounds(date);
  const punches = await db.zkteco_punches.findAll({
    where: {
      facilityId,
      employeeId: employee.id,
      processed: true,
      punchTime: { [Op.between]: [start, end] },
    },
    order: [["punchTime", "ASC"]],
  });

  const attendance = await db.attendance.findOne({
    where: { employeeId: employee.id, facilityId, date },
  });

  if (!punches.length) {
    if (attendance && String(attendance.remarks || "").includes("ZKTeco")) {
      await attendance.destroy();
    }
    return null;
  }

  const reconciled = reconcileDayPunches(punches);
  const clockInPunch = reconciled.clockInPunch;
  const clockOutPunch = reconciled.clockOutPunch;

  for (const punch of reconciled.punches) {
    const isClockOut = clockOutPunch && punch.id === clockOutPunch.id;
    const isClockIn = punch.id === clockInPunch.id;
    await punch.update({
      processNote: isClockOut ? "Clock out" : isClockIn ? "Clock in" : "Punch",
    });
  }

  const clockInTime = toTimeOnly(clockInPunch.punchTime);
  const clockOutTime = clockOutPunch ? toTimeOnly(clockOutPunch.punchTime) : null;
  const actor = createdBy || employee.userId || employee.id;
  const totalHours = clockOutTime
    ? Number(hoursBetween(date, clockInTime, clockOutTime).toFixed(2))
    : 0;

  if (!attendance) {
    return db.attendance.create({
      id: uuidv4(),
      employeeId: employee.id,
      facilityId,
      date,
      clockInTime,
      clockOutTime,
      totalHours,
      overtimeHours: Number(Math.max(0, totalHours - 8).toFixed(2)),
      status: "Present",
      remarks: "ZKTeco device",
      createdBy: actor,
    });
  }

  await attendance.update({
    clockInTime,
    clockOutTime,
    totalHours,
    overtimeHours: Number(Math.max(0, totalHours - 8).toFixed(2)),
    status: attendance.status === "On Leave" ? attendance.status : "Present",
    remarks: attendance.remarks || "ZKTeco device",
    updatedBy: actor,
  });
  return attendance;
}

async function ingestPunches({ device, punches, source }) {
  const summary = {
    received: punches.length,
    stored: 0,
    duplicates: 0,
    matched: 0,
    unmatched: 0,
  };

  for (const punch of punches) {
    const deviceUserId = normalizePin(punch.userId);
    const punchTime =
      punch.timestamp instanceof Date
        ? punch.timestamp
        : new Date(punch.timestamp);
    if (!deviceUserId || Number.isNaN(punchTime.getTime())) continue;

    const employee = await findEmployee(device.facilityId, deviceUserId);
    const payload = {
      id: uuidv4(),
      deviceId: device.id,
      facilityId: device.facilityId,
      deviceUserId,
      employeeId: employee ? employee.id : null,
      punchTime,
      punchState: punch.punch != null ? punch.punch : punch.status || 0,
      verifyMode: punch.status || 0,
      source,
      processed: Boolean(employee),
      processNote: employee ? "Clock in" : "Unmatched",
    };

    let storedPunch = null;
    try {
      storedPunch = await db.zkteco_punches.create(payload);
      summary.stored += 1;
    } catch (error) {
      if (error?.name === "SequelizeUniqueConstraintError") {
        summary.duplicates += 1;
        storedPunch = await db.zkteco_punches.findOne({
          where: {
            deviceId: device.id,
            deviceUserId,
            punchTime,
          },
        });
        if (!storedPunch || storedPunch.processed) continue;
      } else {
        throw error;
      }
    }

    if (employee) {
      if (storedPunch && !storedPunch.processed) {
        await storedPunch.update({
          employeeId: employee.id,
          processed: true,
          processNote: "Clock in",
        });
      }
      await rebuildEmployeeDayAttendance({
        facilityId: device.facilityId,
        employee,
        date: toDateOnly(punchTime),
        createdBy: device.createdBy,
      });
      summary.matched += 1;
    } else {
      summary.unmatched += 1;
    }
  }

  await rematchFacilityPunches(device.facilityId);

  const lastPunch = punches
    .map((p) => (p.timestamp instanceof Date ? p.timestamp : new Date(p.timestamp)))
    .filter((d) => !Number.isNaN(d.getTime()))
    .sort((a, b) => b - a)[0];

  await device.update({
    lastSyncAt: new Date(),
    lastStatus: "ok",
    lastError: null,
    lastPunchAt: lastPunch || device.lastPunchAt,
  });

  return summary;
}

function devicePinForEmployee(employee) {
  const pin = employeeNumberKey(employee.employeeId);
  if (!pin) {
    throw new Error("Employee ID has no number for the device");
  }
  return pin;
}

async function getFacilityDevice(facilityId) {
  const device = await db.zkteco_devices.findOne({
    where: { facilityId, enabled: true },
    order: [["updatedAt", "DESC"]],
  });
  if (!device) {
    throw new Error("Save the attendance device config first");
  }
  return device;
}

async function enrollEmployeeFingerprint({ facilityId, employeeId }) {
  const employee = await db.employees.findOne({
    where: { id: employeeId, facilityId },
  });
  if (!employee) {
    throw new Error("Employee not found");
  }

  const device = await getFacilityDevice(facilityId);
  const reachability = await pingDevice(device);
  if (!reachability.portOpen) {
    throw new Error(reachability.message);
  }
  const pin = devicePinForEmployee(employee);
  const uid = Number(pin);
  const name = `${employee.firstName || ""} ${employee.lastName || ""}`
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);

  const result = await withDevice(
    {
      ip: device.ipAddress,
      port: device.port,
      commKey: device.commKey,
      timeout: 15000,
    },
    async (client) => {
      const users = await client.getUsers().catch(() => []);
      const existing = users.find((row) => String(row.userId) === pin);
      const usedUids = new Set(users.map((row) => Number(row.uid)));
      let resolvedUid = existing ? Number(existing.uid) : uid;
      if (!existing && (usedUids.has(resolvedUid) || !resolvedUid)) {
        resolvedUid = users.reduce((max, row) => Math.max(max, Number(row.uid) || 0), 0) + 1;
      }
      await client.setUser({ uid: resolvedUid, name, userId: pin });
      await client.startEnroll({ uid: resolvedUid, userId: pin, finger: 0 });
      const sizes = await client.readSizes().catch(() => ({}));
      return {
        connected: true,
        leaveDeviceReady: true,
        ipAddress: device.ipAddress,
        port: device.port,
        deviceUserId: pin,
        uid: resolvedUid,
        users: sizes.users || users.length || 0,
      };
    },
  );

  await device.update({
    lastStatus: "ok",
    lastError: null,
  });

  return {
    employee: {
      id: employee.id,
      employeeId: employee.employeeId,
      firstName: employee.firstName,
      lastName: employee.lastName,
    },
    deviceUserId: pin,
    ...result,
    message: `Place the finger on the device to enroll ${name || employee.employeeId} as ${pin}`,
  };
}

function pingHost(ipAddress) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const args = isWin
      ? ["-n", "1", "-w", "1000", ipAddress]
      : ["-c", "1", "-W", "1", ipAddress];
    execFile("ping", args, { timeout: 3000 }, (error, stdout) => {
      const output = String(stdout || "");
      resolve({
        ok: !error && /ttl=/i.test(output),
        ipAddress,
      });
    });
  });
}

function checkTcpPort(ipAddress, port, timeout = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ipAddress, port: Number(port) || 4370 });
    const finish = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

async function pingDevice(device) {
  const ipAddress = device.ipAddress;
  const port = Number(device.port) || 4370;
  const ping = await pingHost(ipAddress);
  const portOpen = await checkTcpPort(ipAddress, port);
  return {
    ipAddress,
    port,
    ping: ping.ok,
    portOpen,
    reachable: ping.ok || portOpen,
    message: portOpen
      ? `Device ${ipAddress}:${port} is reachable`
      : ping.ok
        ? `Device ${ipAddress} answers ping, but port ${port} is closed`
        : `Device ${ipAddress} did not answer ping`,
  };
}

async function testDeviceConnection(device) {
  return withDevice(
    {
      ip: device.ipAddress,
      port: device.port,
      commKey: device.commKey,
    },
    async (client) => {
      const sizes = await client.readSizes().catch(() => ({
        users: 0,
        records: 0,
      }));
      return {
        connected: true,
        ipAddress: device.ipAddress,
        port: device.port,
        users: sizes.users || 0,
        records: sizes.records || 0,
      };
    },
  );
}

async function syncDevice(device, source = "pull") {
  try {
    const punches = await withDevice(
      {
        ip: device.ipAddress,
        port: device.port,
        commKey: device.commKey,
        timeout: 15000,
      },
      (client) => client.getAttendance(),
    );
    const summary = await ingestPunches({ device, punches, source });
    return { success: true, ...summary };
  } catch (error) {
    await device.update({
      lastSyncAt: new Date(),
      lastStatus: "error",
      lastError: error.message,
    });
    throw error;
  }
}

async function rematchFacilityPunches(facilityId) {
  const where = {};
  if (facilityId) where.facilityId = facilityId;
  const punches = await db.zkteco_punches.findAll({ where });
  const rebuildKeys = new Map();
  let matched = 0;

  for (const punch of punches) {
    const previousEmployeeId = punch.employeeId;
    const employee = await findEmployee(punch.facilityId, punch.deviceUserId);
    const date = toDateOnly(punch.punchTime);

    if (previousEmployeeId) {
      rebuildKeys.set(`${punch.facilityId}|${previousEmployeeId}|${date}`, {
        facilityId: punch.facilityId,
        employeeId: previousEmployeeId,
        date,
      });
    }

    if (!employee) {
      await punch.update({
        employeeId: null,
        processed: false,
        processNote: "Unmatched",
      });
      continue;
    }

    await punch.update({
      employeeId: employee.id,
      processed: true,
      processNote: "Clock in",
    });
    rebuildKeys.set(`${punch.facilityId}|${employee.id}|${date}`, {
      facilityId: punch.facilityId,
      employeeId: employee.id,
      date,
      employee,
    });
    matched += 1;
  }

  for (const item of rebuildKeys.values()) {
    const employee =
      item.employee ||
      (await db.employees.findOne({
        where: { id: item.employeeId, facilityId: item.facilityId },
      }));
    if (!employee) {
      const attendance = await db.attendance.findOne({
        where: {
          facilityId: item.facilityId,
          employeeId: item.employeeId,
          date: item.date,
        },
      });
      if (attendance && String(attendance.remarks || "").includes("ZKTeco")) {
        await attendance.destroy();
      }
      continue;
    }
    await rebuildEmployeeDayAttendance({
      facilityId: item.facilityId,
      employee,
      date: item.date,
      createdBy: employee.userId || employee.id,
    });
  }

  return matched;
}

async function reprocessUnmatchedPunches(facilityId) {
  return rematchFacilityPunches(facilityId);
}

async function syncEnabledPullDevices() {
  if (!db.zkteco_devices) return [];
  const devices = await db.zkteco_devices.findAll({
    where: { enabled: true, autoSync: true, mode: "pull" },
  });
  const results = [];
  for (const device of devices) {
    try {
      const summary = await syncDevice(device, "pull");
      results.push({ id: device.id, ...summary });
    } catch (error) {
      results.push({ id: device.id, success: false, error: error.message });
    }
  }
  return results;
}

module.exports = {
  findEmployee,
  ingestPunches,
  testDeviceConnection,
  pingDevice,
  enrollEmployeeFingerprint,
  devicePinForEmployee,
  syncDevice,
  reprocessUnmatchedPunches,
  rematchFacilityPunches,
  reconcileDayPunches,
  syncEnabledPullDevices,
};
