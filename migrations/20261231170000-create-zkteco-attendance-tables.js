"use strict";

/** ZKTeco device config and raw punch log for AA ERP attendance. */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    const names = tables.map((t) =>
      typeof t === "string"
        ? t.toLowerCase()
        : String(t.tableName || t).toLowerCase(),
    );

    if (!names.includes("zkteco_devices")) {
      await queryInterface.createTable("zkteco_devices", {
        id: {
          type: Sequelize.CHAR(36),
          allowNull: false,
          primaryKey: true,
        },
        facilityId: {
          type: Sequelize.CHAR(36),
          allowNull: false,
        },
        name: {
          type: Sequelize.STRING(120),
          allowNull: false,
          defaultValue: "ZKTeco Attendance",
        },
        ipAddress: {
          type: Sequelize.STRING(64),
          allowNull: false,
          defaultValue: "192.168.1.201",
        },
        port: {
          type: Sequelize.INTEGER,
          allowNull: false,
          defaultValue: 4370,
        },
        commKey: {
          type: Sequelize.STRING(16),
          allowNull: false,
          defaultValue: "0",
        },
        serialNumber: {
          type: Sequelize.STRING(64),
          allowNull: true,
        },
        mode: {
          type: Sequelize.ENUM("pull", "push"),
          allowNull: false,
          defaultValue: "pull",
        },
        enabled: {
          type: Sequelize.BOOLEAN,
          allowNull: false,
          defaultValue: true,
        },
        autoSync: {
          type: Sequelize.BOOLEAN,
          allowNull: false,
          defaultValue: true,
        },
        lastSyncAt: {
          type: Sequelize.DATE,
          allowNull: true,
        },
        lastStatus: {
          type: Sequelize.STRING(40),
          allowNull: true,
        },
        lastError: {
          type: Sequelize.TEXT,
          allowNull: true,
        },
        lastPunchAt: {
          type: Sequelize.DATE,
          allowNull: true,
        },
        createdBy: {
          type: Sequelize.CHAR(36),
          allowNull: true,
        },
        updatedBy: {
          type: Sequelize.CHAR(36),
          allowNull: true,
        },
        createdAt: {
          type: Sequelize.DATE,
          allowNull: false,
        },
        updatedAt: {
          type: Sequelize.DATE,
          allowNull: false,
        },
      });

      await queryInterface.addIndex("zkteco_devices", ["facilityId"], {
        name: "zkteco_devices_facility",
      });
      await queryInterface.addIndex("zkteco_devices", ["serialNumber"], {
        name: "zkteco_devices_serial",
      });
    }

    if (!names.includes("zkteco_punches")) {
      await queryInterface.createTable("zkteco_punches", {
        id: {
          type: Sequelize.CHAR(36),
          allowNull: false,
          primaryKey: true,
        },
        deviceId: {
          type: Sequelize.CHAR(36),
          allowNull: false,
        },
        facilityId: {
          type: Sequelize.CHAR(36),
          allowNull: false,
        },
        deviceUserId: {
          type: Sequelize.STRING(64),
          allowNull: false,
        },
        employeeId: {
          type: Sequelize.CHAR(36),
          allowNull: true,
        },
        punchTime: {
          type: Sequelize.DATE,
          allowNull: false,
        },
        punchState: {
          type: Sequelize.INTEGER,
          allowNull: true,
        },
        verifyMode: {
          type: Sequelize.INTEGER,
          allowNull: true,
        },
        source: {
          type: Sequelize.ENUM("pull", "push"),
          allowNull: false,
          defaultValue: "pull",
        },
        processed: {
          type: Sequelize.BOOLEAN,
          allowNull: false,
          defaultValue: false,
        },
        processNote: {
          type: Sequelize.STRING(255),
          allowNull: true,
        },
        createdAt: {
          type: Sequelize.DATE,
          allowNull: false,
        },
        updatedAt: {
          type: Sequelize.DATE,
          allowNull: false,
        },
      });

      await queryInterface.addIndex(
        "zkteco_punches",
        ["deviceId", "deviceUserId", "punchTime"],
        {
          unique: true,
          name: "zkteco_punches_unique_punch",
        },
      );
      await queryInterface.addIndex("zkteco_punches", ["facilityId", "punchTime"], {
        name: "zkteco_punches_facility_time",
      });
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable("zkteco_punches").catch(() => {});
    await queryInterface.dropTable("zkteco_devices").catch(() => {});
  },
};
