"use strict";

const net = require("net");

const USHRT_MAX = 65535;
const CMD_CONNECT = 1000;
const CMD_EXIT = 1001;
const CMD_AUTH = 1102;
const CMD_GET_FREE_SIZES = 50;
const CMD_ATTLOG_RRQ = 13;
const CMD_ACK_OK = 2000;
const CMD_ACK_UNAUTH = 2005;
const CMD_PREPARE_DATA = 1500;
const CMD_DATA = 1501;
const CMD_FREE_DATA = 1502;
const CMD_PREPARE_BUFFER = 1503;
const CMD_READ_BUFFER = 1504;
const CMD_USER_WRQ = 8;
const CMD_USERTEMP_RRQ = 9;
const CMD_STARTENROLL = 61;
const CMD_CANCELCAPTURE = 62;
const CMD_REFRESHDATA = 1013;
const FCT_USER = 5;
const MACHINE_PREPARE_DATA_1 = 20560;
const MACHINE_PREPARE_DATA_2 = 32130;

function writeFixed(buf, offset, value, length) {
  const text = Buffer.alloc(length);
  Buffer.from(String(value || ""), "utf8").copy(text, 0, 0, length);
  text.copy(buf, offset);
}

function encodeUserPacket72({ uid, name, userId }) {
  const buf = Buffer.alloc(72);
  buf.writeUInt16LE(uid, 0);
  buf[2] = 0;
  writeFixed(buf, 11, name, 24);
  writeFixed(buf, 48, userId, 24);
  return buf;
}

function encodeUserPacket28({ uid, name, userId }) {
  const buf = Buffer.alloc(28);
  buf.writeUInt16LE(uid, 0);
  buf[2] = 0;
  writeFixed(buf, 8, name, 8);
  const numericId = Number(userId);
  buf.writeUInt32LE(Number.isFinite(numericId) ? numericId : uid, 24);
  return buf;
}

function createChecksum(buf) {
  let checksum = 0;
  let offset = 0;
  while (offset + 1 < buf.length) {
    checksum += buf.readUInt16LE(offset);
    if (checksum > USHRT_MAX) checksum -= USHRT_MAX;
    offset += 2;
  }
  if (offset < buf.length) checksum += buf[offset];
  while (checksum > USHRT_MAX) checksum -= USHRT_MAX;
  checksum = ~checksum;
  while (checksum < 0) checksum += USHRT_MAX;
  return checksum & 0xffff;
}

function makeCommKey(key, sessionId, ticks = 50) {
  let k = 0;
  const password = Number(key) || 0;
  const session = Number(sessionId) || 0;
  for (let i = 0; i < 32; i += 1) {
    if (password & (1 << i)) k = (k << 1) | 1;
    else k <<= 1;
  }
  k += session;
  const packed = Buffer.alloc(4);
  packed.writeUInt32LE(k >>> 0, 0);
  const reversed = Buffer.from([
    packed[0] ^ 0x5a,
    packed[1] ^ 0x4b,
    packed[2] ^ 0x53,
    packed[3] ^ 0x4f,
  ]);
  const swapped = Buffer.alloc(4);
  swapped[0] = reversed[2];
  swapped[1] = reversed[3];
  swapped[2] = reversed[0];
  swapped[3] = reversed[1];
  const b = ticks & 0xff;
  return Buffer.from([
    swapped[0] ^ b,
    swapped[1] ^ b,
    b,
    swapped[3] ^ b,
  ]);
}

function decodeTime(buf) {
  let t = buf.readUInt32LE(0);
  const second = t % 60;
  t = Math.floor(t / 60);
  const minute = t % 60;
  t = Math.floor(t / 60);
  const hour = t % 24;
  t = Math.floor(t / 24);
  const day = (t % 31) + 1;
  t = Math.floor(t / 31);
  const month = (t % 12) + 1;
  t = Math.floor(t / 12);
  const year = t + 2000;
  return new Date(year, month - 1, day, hour, minute, second);
}

function tcpWrap(payload) {
  const top = Buffer.alloc(8);
  top.writeUInt16LE(MACHINE_PREPARE_DATA_1, 0);
  top.writeUInt16LE(MACHINE_PREPARE_DATA_2, 2);
  top.writeUInt32LE(payload.length, 4);
  return Buffer.concat([top, payload]);
}

class ZktecoClient {
  constructor({ ip, port = 4370, commKey = 0, timeout = 8000 } = {}) {
    this.ip = ip;
    this.port = Number(port) || 4370;
    this.commKey = commKey == null || commKey === "" ? 0 : commKey;
    this.timeout = timeout;
    this.socket = null;
    this.sessionId = 0;
    this.replyId = USHRT_MAX - 1;
    this.connected = false;
    this.records = 0;
    this.users = 0;
    this._rx = Buffer.alloc(0);
  }

  createHeader(command, payload = Buffer.alloc(0)) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const blank = Buffer.alloc(8 + body.length);
    blank.writeUInt16LE(command, 0);
    blank.writeUInt16LE(0, 2);
    blank.writeUInt16LE(this.sessionId, 4);
    blank.writeUInt16LE(this.replyId, 6);
    body.copy(blank, 8);
    const checksum = createChecksum(blank);
    this.replyId += 1;
    if (this.replyId >= USHRT_MAX) this.replyId -= USHRT_MAX;
    const header = Buffer.alloc(8 + body.length);
    header.writeUInt16LE(command, 0);
    header.writeUInt16LE(checksum, 2);
    header.writeUInt16LE(this.sessionId, 4);
    header.writeUInt16LE(this.replyId, 6);
    body.copy(header, 8);
    return header;
  }

  connectSocket() {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to ${this.ip}:${this.port}`));
      }, this.timeout);

      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      socket.connect(this.port, this.ip, () => {
        clearTimeout(timer);
        socket.setTimeout(this.timeout);
        this.socket = socket;
        this._rx = Buffer.alloc(0);
        socket.on("data", (chunk) => {
          this._rx = Buffer.concat([this._rx, chunk]);
        });
        resolve();
      });
    });
  }

  waitForBytes(size) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (!this.socket) {
          reject(new Error("Device socket is closed"));
          return;
        }
        if (this._rx.length >= size) {
          const out = this._rx.slice(0, size);
          this._rx = this._rx.slice(size);
          resolve(out);
          return;
        }
        if (Date.now() - started > this.timeout) {
          reject(new Error("Timed out waiting for device response"));
          return;
        }
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  async readTcpPacket() {
    const header = await this.waitForBytes(8);
    const start1 = header.readUInt16LE(0);
    const start2 = header.readUInt16LE(2);
    const length = header.readUInt32LE(4);
    if (start1 !== MACHINE_PREPARE_DATA_1 || start2 !== MACHINE_PREPARE_DATA_2) {
      throw new Error("Invalid response from attendance device");
    }
    const payload = length > 0 ? await this.waitForBytes(length) : Buffer.alloc(0);
    return payload;
  }

  async sendCommand(command, payload = Buffer.alloc(0)) {
    if (!this.socket) throw new Error("Not connected to device");
    const packet = tcpWrap(this.createHeader(command, payload));
    this.socket.write(packet);
    const data = await this.readTcpPacket();
    if (data.length < 8) throw new Error("Device returned an empty response");
    const reply = {
      code: data.readUInt16LE(0),
      sessionId: data.readUInt16LE(4),
      replyId: data.readUInt16LE(6),
      data: data.slice(8),
      raw: data,
    };
    this.replyId = reply.replyId;
    return reply;
  }

  async connect() {
    await this.connectSocket();
    this.sessionId = 0;
    this.replyId = USHRT_MAX - 1;
    const hello = await this.sendCommand(CMD_CONNECT);
    this.sessionId = hello.sessionId;

    if (hello.code === CMD_ACK_UNAUTH) {
      const auth = await this.sendCommand(
        CMD_AUTH,
        makeCommKey(this.commKey, this.sessionId),
      );
      if (auth.code !== CMD_ACK_OK) {
        throw new Error("Device rejected the Comm Key");
      }
    } else if (hello.code !== CMD_ACK_OK) {
      throw new Error(`Device refused connection (code ${hello.code})`);
    }

    this.connected = true;
    return true;
  }

  async readSizes() {
    const reply = await this.sendCommand(CMD_GET_FREE_SIZES);
    if (reply.data.length >= 80) {
      this.users = reply.data.readInt32LE(16);
      this.records = reply.data.readInt32LE(32);
    }
    return { users: this.users, records: this.records };
  }

  async receiveChunk(reply) {
    if (reply.code === CMD_DATA) return reply.data;
    if (reply.code !== CMD_PREPARE_DATA) return null;
    const size = reply.data.length >= 4 ? reply.data.readUInt32LE(0) : 0;
    const chunks = [];
    let remaining = size;
    while (remaining > 0) {
      const packet = await this.readTcpPacket();
      if (packet.length < 8) break;
      const code = packet.readUInt16LE(0);
      if (code === CMD_DATA) {
        const body = packet.slice(8);
        chunks.push(body);
        remaining -= body.length;
      } else if (code === CMD_ACK_OK) {
        break;
      } else {
        break;
      }
    }
    try {
      await this.readTcpPacket();
    } catch (_) {
      // ACK after data is optional on some firmware.
    }
    return Buffer.concat(chunks);
  }

  async readWithBuffer(command, fct = 0, ext = 0) {
    const commandString = Buffer.alloc(11);
    commandString.writeInt8(1, 0);
    commandString.writeInt16LE(command, 1);
    commandString.writeInt32LE(fct, 3);
    commandString.writeInt32LE(ext, 7);

    const reply = await this.sendCommand(CMD_PREPARE_BUFFER, commandString);
    if (reply.code === CMD_DATA) return reply.data;
    if (reply.code !== CMD_ACK_OK && reply.code !== CMD_PREPARE_DATA) {
      throw new Error("Device does not support buffered reads");
    }

    if (reply.code === CMD_PREPARE_DATA) {
      const data = await this.receiveChunk(reply);
      await this.sendCommand(CMD_FREE_DATA).catch(() => {});
      return data || Buffer.alloc(0);
    }

    const size = reply.data.length >= 5 ? reply.data.readUInt32LE(1) : 0;
    const maxChunk = 0xffc0;
    const packets = Math.floor(size / maxChunk);
    const remain = size % maxChunk;
    const parts = [];
    let start = 0;
    for (let i = 0; i < packets; i += 1) {
      parts.push(await this.readChunk(start, maxChunk));
      start += maxChunk;
    }
    if (remain) parts.push(await this.readChunk(start, remain));
    await this.sendCommand(CMD_FREE_DATA).catch(() => {});
    return Buffer.concat(parts);
  }

  async readChunk(start, size) {
    const payload = Buffer.alloc(8);
    payload.writeInt32LE(start, 0);
    payload.writeInt32LE(size, 4);
    const reply = await this.sendCommand(CMD_READ_BUFFER, payload);
    const data = await this.receiveChunk(reply);
    if (!data) throw new Error("Failed to read attendance data from device");
    return data;
  }

  parseUsers(buffer, userCount = 0) {
    if (!buffer || buffer.length < 4) return [];
    const totalSize = buffer.readUInt32LE(0);
    const count = userCount || this.users || 0;
    const packetSize = count > 0 ? Math.floor(totalSize / count) : 72;
    let data = buffer.slice(4);
    const users = [];

    const pushUser = (uid, name, userId) => {
      const pin = String(userId || "").replace(/\0/g, "").trim();
      if (!uid && !pin) return;
      users.push({
        uid,
        name: String(name || "").replace(/\0/g, "").trim(),
        userId: pin || String(uid),
      });
    };

    if (packetSize === 28) {
      while (data.length >= 28) {
        pushUser(
          data.readUInt16LE(0),
          data.slice(8, 16).toString("utf8"),
          String(data.readUInt32LE(24)),
        );
        data = data.slice(28);
      }
      return users;
    }

    const size = packetSize >= 72 ? packetSize : 72;
    while (data.length >= 72) {
      pushUser(
        data.readUInt16LE(0),
        data.slice(11, 35).toString("utf8"),
        data.slice(48, 72).toString("utf8"),
      );
      data = data.slice(size);
    }
    return users;
  }

  async getUsers() {
    await this.readSizes().catch(() => {});
    let buffer;
    try {
      buffer = await this.readWithBuffer(CMD_USERTEMP_RRQ, FCT_USER);
    } catch (_) {
      const reply = await this.sendCommand(CMD_USERTEMP_RRQ);
      buffer = (await this.receiveChunk(reply)) || reply.data;
    }
    return this.parseUsers(buffer, this.users);
  }

  parseAttendance(buffer) {
    if (!buffer || buffer.length < 4) return [];
    const totalSize = buffer.readUInt32LE(0);
    const records = this.records || 0;
    const recordSize = records > 0 ? Math.floor(totalSize / records) : 40;
    let data = buffer.slice(4);
    const punches = [];

    const pushPunch = (userId, timestamp, status, punch) => {
      if (!userId || !timestamp || Number.isNaN(timestamp.getTime())) return;
      punches.push({
        userId: String(userId).trim(),
        timestamp,
        status: status || 0,
        punch: punch || 0,
      });
    };

    if (recordSize === 8) {
      while (data.length >= 8) {
        const uid = data.readUInt16LE(0);
        const status = data.readUInt8(2);
        const timestamp = decodeTime(data.slice(3, 7));
        const punch = data.readUInt8(7);
        pushPunch(String(uid), timestamp, status, punch);
        data = data.slice(8);
      }
      return punches;
    }

    if (recordSize === 16) {
      while (data.length >= 16) {
        const userId = data.readUInt32LE(0);
        const timestamp = decodeTime(data.slice(4, 8));
        const status = data.readUInt8(8);
        const punch = data.readUInt8(9);
        pushPunch(String(userId), timestamp, status, punch);
        data = data.slice(16);
      }
      return punches;
    }

    const size = recordSize >= 40 ? recordSize : 40;
    while (data.length >= 40) {
      const userId = data
        .slice(2, 26)
        .toString("utf8")
        .replace(/\0/g, "")
        .trim();
      const status = data.readUInt8(26);
      const timestamp = decodeTime(data.slice(27, 31));
      const punch = data.readUInt8(31);
      pushPunch(userId || String(data.readUInt16LE(0)), timestamp, status, punch);
      data = data.slice(size);
    }
    return punches;
  }

  async refreshData() {
    await this.sendCommand(CMD_REFRESHDATA).catch(() => {});
  }

  async setUser({ uid, name, userId }) {
    const packet72 = encodeUserPacket72({ uid, name, userId });
    let reply = await this.sendCommand(CMD_USER_WRQ, packet72);
    if (reply.code !== CMD_ACK_OK) {
      const packet28 = encodeUserPacket28({ uid, name, userId });
      reply = await this.sendCommand(CMD_USER_WRQ, packet28);
    }
    if (reply.code !== CMD_ACK_OK) {
      throw new Error("Device rejected the employee user record");
    }
    await this.refreshData();
    return true;
  }

  async startEnroll({ uid, userId, finger = 0 }) {
    await this.cancelCapture();
    const packet72 = Buffer.alloc(26);
    writeFixed(packet72, 0, userId, 24);
    packet72[24] = finger;
    packet72[25] = 1;
    let reply = await this.sendCommand(CMD_STARTENROLL, packet72);
    if (reply.code !== CMD_ACK_OK) {
      const packet28 = Buffer.alloc(3);
      packet28.writeUInt16LE(uid, 0);
      packet28[2] = finger;
      reply = await this.sendCommand(CMD_STARTENROLL, packet28);
    }
    if (reply.code !== CMD_ACK_OK) {
      throw new Error("Device could not start fingerprint enrollment");
    }
    return true;
  }

  async cancelCapture() {
    await this.sendCommand(CMD_CANCELCAPTURE).catch(() => {});
  }

  async getAttendance() {
    await this.readSizes().catch(() => {});
    let buffer;
    try {
      buffer = await this.readWithBuffer(CMD_ATTLOG_RRQ);
    } catch (_) {
      const reply = await this.sendCommand(CMD_ATTLOG_RRQ);
      buffer = (await this.receiveChunk(reply)) || reply.data;
    }
    return this.parseAttendance(buffer);
  }

  async disconnect({ exit = true } = {}) {
    try {
      if (exit && this.socket && this.connected) {
        await this.sendCommand(CMD_EXIT).catch(() => {});
      }
    } finally {
      this.connected = false;
      if (this.socket) {
        this.socket.destroy();
        this.socket = null;
      }
    }
  }
}

async function withDevice(config, worker) {
  const client = new ZktecoClient(config);
  let leaveOpen = false;
  try {
    await client.connect();
    const result = await worker(client);
    leaveOpen = Boolean(result && result.leaveDeviceReady);
    return result;
  } finally {
    await client.disconnect({ exit: !leaveOpen });
  }
}

module.exports = {
  ZktecoClient,
  withDevice,
};
