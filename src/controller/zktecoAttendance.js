"use strict";

const { v4: uuidv4 } = require("uuid");
const { Op } = require("sequelize");
const db = require("../models");
const {
  testDeviceConnection,
  pingDevice,
  syncDevice,
  enrollEmployeeFingerprint,
} = require("../services/zktecoAttendanceService");

function publicDevice(device) {
  if (!device) return null;
  const json = device.toJSON ? device.toJSON() : device;
  return {
    ...json,
    commKey: json.commKey ? "******" : "0",
    hasCommKey: Boolean(json.commKey && json.commKey !== "0"),
  };
}

function resolveFacilityId(req) {
  return (
    req.body?.facilityId ||
    req.query?.facilityId ||
    req.user?.facilityId ||
    ""
  );
}

exports.listDevices = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    const devices = await db.zkteco_devices.findAll({
      where: { facilityId },
      order: [["createdAt", "DESC"]],
    });
    res.json({ success: true, data: devices.map(publicDevice) });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error loading attendance devices",
      error: error.message,
    });
  }
};

exports.saveDevice = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const {
      id,
      name,
      ipAddress,
      port,
      commKey,
      serialNumber,
      mode,
      enabled,
      autoSync,
      createdBy,
      updatedBy,
    } = req.body || {};

    if (!facilityId || !ipAddress) {
      return res.status(400).json({
        success: false,
        message: "facilityId and IP address are required",
      });
    }

    const values = {
      facilityId,
      name: name || "ZKTeco Attendance",
      ipAddress: String(ipAddress).trim(),
      port: Number(port) || 4370,
      serialNumber: serialNumber ? String(serialNumber).trim() : null,
      mode: mode === "push" ? "push" : "pull",
      enabled: enabled !== false,
      autoSync: autoSync !== false,
      updatedBy: updatedBy || req.user?.id || null,
    };

    if (commKey !== undefined && commKey !== "" && commKey !== "******") {
      values.commKey = String(commKey);
    }

    if (values.serialNumber) {
      const serialOwner = await db.zkteco_devices.findOne({
        where: {
          serialNumber: values.serialNumber,
          ...(id ? { id: { [Op.ne]: id } } : {}),
        },
      });
      if (serialOwner) {
        return res.status(400).json({
          success: false,
          message: "This device serial number is already registered to another business",
        });
      }
    }

    let device;
    if (id) {
      device = await db.zkteco_devices.findOne({ where: { id, facilityId } });
      if (!device) {
        return res.status(404).json({
          success: false,
          message: "Device not found",
        });
      }
      await device.update(values);
    } else {
      device = await db.zkteco_devices.create({
        id: uuidv4(),
        commKey: values.commKey || "0",
        createdBy: createdBy || req.user?.id || null,
        ...values,
      });
    }

    res.json({
      success: true,
      message: "Device configuration saved",
      data: publicDevice(device),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error saving device configuration",
      error: error.message,
    });
  }
};

exports.deleteDevice = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const device = await db.zkteco_devices.findOne({
      where: { id: req.params.id, facilityId },
    });
    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      });
    }
    await db.zkteco_punches.destroy({ where: { deviceId: device.id } });
    await device.destroy();
    res.json({ success: true, message: "Device removed" });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error removing device",
      error: error.message,
    });
  }
};

exports.testConnection = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const device = req.params.id
      ? await db.zkteco_devices.findOne({
          where: { id: req.params.id, facilityId },
        })
      : null;

    const config = device || {
      ipAddress: req.body?.ipAddress,
      port: req.body?.port || 4370,
      commKey: req.body?.commKey || "0",
    };

    if (!config.ipAddress) {
      return res.status(400).json({
        success: false,
        message: "IP address is required",
      });
    }

    const result = await testDeviceConnection(config);
    if (device) {
      await device.update({
        lastStatus: "ok",
        lastError: null,
      });
    }
    res.json({
      success: true,
      message: "Connected to attendance device",
      data: result,
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Could not connect to attendance device",
    });
  }
};

exports.syncNow = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const device = await db.zkteco_devices.findOne({
      where: { id: req.params.id, facilityId },
    });
    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      });
    }
    const summary = await syncDevice(device, "pull");
    res.json({
      success: true,
      message: "Attendance synced from device",
      data: summary,
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Could not sync attendance device",
    });
  }
};

exports.apiPing = async (req, res) => {
  res.json({
    success: true,
    message: "AA ERP attendance API is ready",
    data: {
      ok: true,
      pid: process.pid,
      startedAt: req.app?.locals?.startedAt || null,
      features: {
        zktecoEnroll: true,
        zktecoPing: true,
      },
    },
  });
};

exports.pingSavedDevice = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const device = req.params.id
      ? await db.zkteco_devices.findOne({
          where: { id: req.params.id, facilityId },
        })
      : await db.zkteco_devices.findOne({
          where: { facilityId, enabled: true },
          order: [["updatedAt", "DESC"]],
        });
    const config = device || {
      ipAddress: req.body?.ipAddress || req.query?.ipAddress,
      port: req.body?.port || req.query?.port || 4370,
    };
    if (!config.ipAddress) {
      return res.status(400).json({
        success: false,
        message: "Save the attendance device config first",
      });
    }
    const result = await pingDevice(config);
    if (device) {
      await device.update({
        lastStatus: result.reachable ? "ok" : "offline",
        lastError: result.reachable ? null : result.message,
      });
    }
    res.status(result.reachable ? 200 : 400).json({
      success: result.reachable,
      message: result.message,
      data: result,
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Could not ping attendance device",
    });
  }
};

exports.enrollEmployee = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    const employeeId = req.params.employeeId || req.body?.employeeId;
    if (!facilityId || !employeeId) {
      return res.status(400).json({
        success: false,
        message: "facilityId and employeeId are required",
      });
    }
    const data = await enrollEmployeeFingerprint({ facilityId, employeeId });
    res.json({
      success: true,
      message: data.message,
      data,
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message || "Could not start fingerprint enrollment",
    });
  }
};

exports.serverInfo = async (req, res) => {
  try {
    const host = req.get("host") || "localhost:42844";
    const proto = req.protocol || "http";
    const basePath = process.env.BASE_PATH || "/aa_erp";
    const facilityId = resolveFacilityId(req);
    const device = facilityId
      ? await db.zkteco_devices.findOne({
          where: { facilityId, enabled: true },
          order: [["updatedAt", "DESC"]],
        })
      : null;
    res.json({
      success: true,
      data: {
        localApi: "http://localhost:42844",
        productionApi: "https://nexifour.ng/nexifour",
        admsOnline: {
          serverAddress: "nexifour.ng",
          port: 42844,
          https: false,
          path: device?.serialNumber
            ? `/iclock/cdata/${device.serialNumber}`
            : "/iclock/cdata",
          url: device?.serialNumber
            ? `https://nexifour.ng/nexifour/iclock/cdata/${device.serialNumber}`
            : "https://nexifour.ng/nexifour/iclock/cdata",
        },
        currentApi: `${proto}://${host}${basePath === "/" ? "" : basePath}`,
        device: {
          ipAddress: device?.ipAddress || "192.168.1.252",
          port: device?.port || 4370,
          mode: device?.mode || "pull",
        },
        endpoints: {
          ping: "GET /api/hr/zkteco/ping",
          pingDevice: "POST /api/hr/zkteco/devices/ping",
          serverInfo: "GET /api/hr/zkteco/server-info",
          listDevices: "GET /api/hr/zkteco/devices?facilityId=",
          saveDevice: "POST /api/hr/zkteco/devices",
          testDevice: "POST /api/hr/zkteco/devices/:id/test",
          syncDevice: "POST /api/hr/zkteco/devices/:id/sync",
          enrollFingerprint: "POST /api/hr/zkteco/employees/:employeeId/enroll",
          punches: "GET /api/hr/zkteco/punches?facilityId=",
          adms: "POST /iclock/cdata/:serial",
        },
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || "Could not load attendance server info",
    });
  }
};

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

exports.listPunches = async (req, res) => {
  try {
    const facilityId = resolveFacilityId(req);
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 8, 1), 50);
    const search = String(req.query.search || "").trim();
    let date = String(req.query.date || "").trim();

    if (!date) {
      date = localDateKey(new Date());
    }

    const start = new Date(`${date}T00:00:00`);
    const end = new Date(`${date}T23:59:59.999`);
    const where = {
      facilityId,
      punchTime: { [Op.between]: [start, end] },
    };
    if (search) {
      const matchedEmployees = await db.employees.findAll({
        where: {
          facilityId,
          [Op.or]: [
            { employeeId: { [Op.like]: `%${search}%` } },
            { firstName: { [Op.like]: `%${search}%` } },
            { lastName: { [Op.like]: `%${search}%` } },
          ],
        },
        attributes: ["id"],
      });
      const employeeIds = matchedEmployees.map((row) => row.id);
      where[Op.or] = [
        { deviceUserId: { [Op.like]: `%${search}%` } },
        { processNote: { [Op.like]: `%${search}%` } },
        ...(employeeIds.length ? [{ employeeId: { [Op.in]: employeeIds } }] : []),
      ];
    }

    const include = [
      {
        model: db.employees,
        as: "employee",
        attributes: ["id", "employeeId", "firstName", "lastName"],
        required: false,
      },
    ];

    const { count, rows } = await db.zkteco_punches.findAndCountAll({
      where,
      include,
      order: [["punchTime", "DESC"]],
      limit,
      offset: (page - 1) * limit,
      distinct: true,
    });

    const dayRows = await db.zkteco_punches.findAll({
      where: {
        facilityId,
        punchTime: { [Op.between]: [start, end] },
      },
      attributes: ["processed", "processNote"],
    });
    const summary = dayRows.reduce(
      (acc, row) => {
        acc.total += 1;
        if (row.processed) acc.matched += 1;
        else acc.unmatched += 1;
        const note = String(row.processNote || "").toLowerCase();
        if (note.includes("clock in")) acc.clockIn += 1;
        else if (note.includes("clock out")) acc.clockOut += 1;
        return acc;
      },
      { total: 0, matched: 0, unmatched: 0, clockIn: 0, clockOut: 0 },
    );

    res.json({
      success: true,
      data: rows,
      date,
      summary,
      pagination: {
        total: count,
        page,
        limit,
        pages: Math.max(Math.ceil(count / limit), 1),
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error loading device punches",
      error: error.message,
    });
  }
};
