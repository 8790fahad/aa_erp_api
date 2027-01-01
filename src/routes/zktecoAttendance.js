"use strict";

const passport = require("passport");
const controller = require("../controller/zktecoAttendance");
const adms = require("../controller/zktecoAdms");

const authenticate = passport.authenticate("jwt", { session: false });

module.exports = (app) => {
  app.get("/iclock/cdata", adms.cdata);
  app.post("/iclock/cdata", adms.cdata);
  app.get("/iclock/cdata/:serial", adms.cdata);
  app.post("/iclock/cdata/:serial", adms.cdata);
  app.get("/iclock/getrequest", adms.getrequest);
  app.post("/iclock/devicecmd", adms.devicecmd);
  app.get("/iclock/registry", adms.registry);
  app.post("/iclock/registry", adms.registry);
  app.get("/iclock/ping", adms.ping);
  app.post("/iclock/ping", adms.ping);

  app.get("/api/hr/zkteco/ping", controller.apiPing);
  app.get("/api/hr/zkteco/devices", authenticate, controller.listDevices);
  app.post("/api/hr/zkteco/devices", authenticate, controller.saveDevice);
  app.delete("/api/hr/zkteco/devices/:id", authenticate, controller.deleteDevice);
  app.post(
    "/api/hr/zkteco/devices/ping",
    authenticate,
    controller.pingSavedDevice,
  );
  app.post(
    "/api/hr/zkteco/devices/:id/ping",
    authenticate,
    controller.pingSavedDevice,
  );
  app.post(
    "/api/hr/zkteco/devices/test",
    authenticate,
    controller.testConnection,
  );
  app.post(
    "/api/hr/zkteco/devices/:id/test",
    authenticate,
    controller.testConnection,
  );
  app.post("/api/hr/zkteco/devices/:id/sync", authenticate, controller.syncNow);
  app.get("/api/hr/zkteco/punches", authenticate, controller.listPunches);
  app.get("/api/hr/zkteco/server-info", authenticate, controller.serverInfo);
  app.post(
    "/api/hr/zkteco/employees/:employeeId/enroll",
    authenticate,
    controller.enrollEmployee,
  );
};
