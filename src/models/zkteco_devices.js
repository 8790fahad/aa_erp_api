"use strict";

module.exports = (sequelize, DataTypes) => {
  const ZktecoDevice = sequelize.define(
    "zkteco_devices",
    {
      id: {
        type: DataTypes.CHAR(36),
        allowNull: false,
        primaryKey: true,
      },
      facilityId: {
        type: DataTypes.CHAR(36),
        allowNull: false,
      },
      name: {
        type: DataTypes.STRING(120),
        allowNull: false,
        defaultValue: "ZKTeco Attendance",
      },
      ipAddress: {
        type: DataTypes.STRING(64),
        allowNull: false,
        defaultValue: "192.168.1.201",
      },
      port: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 4370,
      },
      commKey: {
        type: DataTypes.STRING(16),
        allowNull: false,
        defaultValue: "0",
      },
      serialNumber: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      mode: {
        type: DataTypes.ENUM("pull", "push"),
        allowNull: false,
        defaultValue: "pull",
      },
      enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      autoSync: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      lastSyncAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      lastStatus: {
        type: DataTypes.STRING(40),
        allowNull: true,
      },
      lastError: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      lastPunchAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      createdBy: {
        type: DataTypes.CHAR(36),
        allowNull: true,
      },
      updatedBy: {
        type: DataTypes.CHAR(36),
        allowNull: true,
      },
    },
    {
      tableName: "zkteco_devices",
      timestamps: true,
    },
  );

  ZktecoDevice.associate = (models) => {
    if (models.zkteco_punches) {
      ZktecoDevice.hasMany(models.zkteco_punches, {
        foreignKey: "deviceId",
        as: "punches",
        constraints: false,
      });
    }
  };

  return ZktecoDevice;
};
