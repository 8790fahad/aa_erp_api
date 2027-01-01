"use strict";

const { execSync } = require("child_process");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const port = Number(process.env.PORT) || 42844;

function run(command) {
  try {
    return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (_) {
    return "";
  }
}

function listeningPids() {
  if (process.platform === "win32") {
    const output = run(
      `powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess"`,
    );
    return [...new Set(output.split(/\s+/).map((value) => Number(value)).filter(Boolean))];
  }
  const output = run(`lsof -tiTCP:${port} -sTCP:LISTEN`);
  return [...new Set(output.split(/\s+/).map((value) => Number(value)).filter(Boolean))];
}

function commandLine(pid) {
  if (process.platform === "win32") {
    return run(
      `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"ProcessId=${pid}\\").CommandLine"`,
    );
  }
  return run(`ps -p ${pid} -o args=`);
}

function isAaErpApi(pid) {
  const cmd = commandLine(pid).toLowerCase();
  return (
    cmd.includes("aa_erp_api") ||
    cmd.includes("babel-node src/app.js") ||
    cmd.includes("nodemon")
  );
}

const pids = listeningPids().filter((pid) => pid !== process.pid);
if (!pids.length) {
  process.exit(0);
}

for (const pid of pids) {
  if (!isAaErpApi(pid)) {
    console.error(
      `[free-dev-port] Port ${port} is used by PID ${pid}, which is not AA ERP API. Stop that process first.`,
    );
    process.exit(1);
  }
  try {
    process.kill(pid);
    console.log(`[free-dev-port] Stopped leftover AA ERP API PID ${pid} on port ${port}`);
  } catch (error) {
    console.error(`[free-dev-port] Could not stop PID ${pid}: ${error.message}`);
    process.exit(1);
  }
}
