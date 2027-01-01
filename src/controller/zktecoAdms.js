"use strict";

const db = require("../models");
const { ingestPunches } = require("../services/zktecoAttendanceService");

function readSerial(req) {
  return String(req.query.SN || req.query.sn || "").trim();
}

function parsePunchTime(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseAttlog(body) {
  const text = Buffer.isBuffer(body)
    ? body.toString("utf8")
    : String(body || "");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t");
      return {
        userId: parts[0],
        timestamp: parsePunchTime(parts[1]),
        punch: Number(parts[2] || 0),
        status: Number(parts[3] || 0),
      };
    })
    .filter((row) => row.userId && row.timestamp);
}

function looksLikeAttlog(body) {
  const text = Buffer.isBuffer(body)
    ? body.toString("utf8")
    : String(body || "");
  return /\d+\t\d{4}-\d{2}-\d{2}/.test(text);
}

async function findDeviceBySerial(serial) {
  if (!db.zkteco_devices) return null;

  if (serial) {
    const bySerial = await db.zkteco_devices.findOne({
      where: { serialNumber: serial, enabled: true },
    });
    if (bySerial) return bySerial;
  }

  const enabled = await db.zkteco_devices.findAll({
    where: { enabled: true },
    order: [["updatedAt", "DESC"]],
  });
  if (enabled.length === 1) {
    const device = enabled[0];
    if (serial && device.serialNumber !== serial) {
      await device.update({ serialNumber: serial });
    }
    return device;
  }

  return null;
}

async function markDeviceOnline(device, note) {
  if (!device) return;
  await device.update({
    lastSyncAt: new Date(),
    lastStatus: "ok",
    lastError: note || null,
  });
}

function handshake(serial) {
  return [
    `GET OPTION FROM: ${serial}`,
    "ATTLOGStamp=None",
    "OPERLOGStamp=9999",
    "ATTPHOTOStamp=None",
    "ErrorDelay=30",
    "Delay=10",
    "TransTimes=00:00;14:05",
    "TransInterval=1",
    "TransFlag=TransData AttLog OpLog",
    "TimeZone=1",
    "Realtime=1",
    "Encrypt=None",
  ].join("\n");
}

exports.cdata = async (req, res) => {
  try {
    const serial = readSerial(req);
    const device = await findDeviceBySerial(serial);

    if (req.method === "GET") {
      await markDeviceOnline(device);
      res.type("text/plain").send(handshake(serial || "UNKNOWN"));
      return;
    }

    if (!device) {
      console.warn(
        `[zkteco-adms] punch ignored, no enabled device for serial ${serial || "UNKNOWN"}`,
      );
      res.type("text/plain").send("OK");
      return;
    }

    const table = String(req.query.table || "").toUpperCase();
    if (table === "ATTLOG" || table === "RTLOG" || looksLikeAttlog(req.body)) {
      const punches = parseAttlog(req.body);
      if (punches.length) {
        await ingestPunches({ device, punches, source: "push" });
      } else {
        await markDeviceOnline(device);
      }
    } else {
      await markDeviceOnline(device);
    }

    res.type("text/plain").send("OK");
  } catch (error) {
    console.error("[zkteco-adms] cdata error:", error.message);
    res.type("text/plain").send("OK");
  }
};

exports.getrequest = async (req, res) => {
  try {
    const device = await findDeviceBySerial(readSerial(req));
    await markDeviceOnline(device);
  } catch (error) {
    console.error("[zkteco-adms] getrequest error:", error.message);
  }
  res.type("text/plain").send("OK");
};

exports.devicecmd = async (req, res) => {
  res.type("text/plain").send("OK");
};

exports.registry = async (req, res) => {
  res.type("text/plain").send("RegistryCode=0");
};

exports.ping = async (req, res) => {
  res.type("text/plain").send("OK");
};
