"use strict";

module.exports = (sequelize, DataTypes) => {
  const ZktecoPunch = sequelize.define(
    "zkteco_punches",
    {
      id: {
        type: DataTypes.CHAR(36),
        allowNull: false,
        primaryKey: true,
      },
      deviceId: {
        type: DataTypes.CHAR(36),
        allowNull: false,
      },
      facilityId: {
        type: DataTypes.CHAR(36),
        allowNull: false,
      },
      deviceUserId: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      employeeId: {
        type: DataTypes.CHAR(36),
        allowNull: true,
      },
      punchTime: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      punchState: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      verifyMode: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      source: {
        type: DataTypes.ENUM("pull", "push"),
        allowNull: false,
        defaultValue: "pull",
      },
      processed: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      processNote: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
    },
    {
      tableName: "zkteco_punches",
      timestamps: true,
    },
  );

  ZktecoPunch.associate = (models) => {
    if (models.zkteco_devices) {
      ZktecoPunch.belongsTo(models.zkteco_devices, {
        foreignKey: "deviceId",
        as: "device",
        constraints: false,
      });
    }
    if (models.employees) {
      ZktecoPunch.belongsTo(models.employees, {
        foreignKey: "employeeId",
        as: "employee",
        constraints: false,
      });
    }
  };

  return ZktecoPunch;
};
