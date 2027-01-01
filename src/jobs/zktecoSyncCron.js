"use strict";

const cron = require("node-cron");
const { syncEnabledPullDevices } = require("../services/zktecoAttendanceService");

let started = false;

function startZktecoSyncCron() {
  if (started) return;
  started = true;

  cron.schedule("*/2 * * * *", async () => {
    try {
      const results = await syncEnabledPullDevices();
      const failed = results.filter((row) => row.success === false);
      if (failed.length) {
        console.warn(
          `[zkteco-sync] ${failed.length} device(s) failed:`,
          failed.map((row) => row.error).join("; "),
        );
      }
    } catch (error) {
      console.error("[zkteco-sync] cron error:", error.message);
    }
  });

  console.log("[zkteco-sync] Attendance device sync scheduled every 2 minutes");
}

module.exports = { startZktecoSyncCron };
