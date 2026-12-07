"use strict";
const { bankAccountIdField, attachBankAccountIdHooks } = require("../utils/bankAccountId");
module.exports = (sequelize, DataTypes) => {
  const SupplierEntry = sequelize.define(
    "SupplierEntry",
    {
      entry_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      supplier_number: { type: DataTypes.STRING, allowNull: false },
      receiptNo: { type: DataTypes.STRING },
      description: { type: DataTypes.STRING },
      qty_in: { type: DataTypes.FLOAT, defaultValue: 0 },
      qty_out: { type: DataTypes.FLOAT, defaultValue: 0 },
      cost: { type: DataTypes.FLOAT, defaultValue: 0 },
      vat_amount: { type: DataTypes.DECIMAL(18, 2), allowNull: false, defaultValue: 0 },
      bank_account_id: bankAccountIdField(DataTypes),
      transaction_date: { type: DataTypes.DATE },
      facilityId: {
        type: DataTypes.STRING,
        collate: "utf8mb4_unicode_ci",
        references: {
          model: "business",
          key: "id",
        },
      },
      mode_of_payment: { type: DataTypes.STRING },
      cheque_no: { type: DataTypes.STRING },
      type: { type: DataTypes.ENUM("discount","service", "tax", "payment", "purchase", "opening_balance") },
      link_id: { type: DataTypes.STRING },
      created_by: {
        type: DataTypes.STRING(50),
        allowNull: true,
        references: {
          model: "users",
          key: "id",
        },
      },
    },
    {
      tableName: "supplier_entries",
      timestamps: true,
      createdAt: "created_at",
      updatedAt: false,
      charset: "utf8mb4",
      collate: "utf8mb4_unicode_ci",
    }
  );

  SupplierEntry.associate = function (models) {
    // SupplierEntry belongs to Supplier
    if (models.SuppliersInfo) {
      SupplierEntry.belongsTo(models.SuppliersInfo, {
        foreignKey: "supplier_number",
        as: "supplier",
      });
    }

    // SupplierEntry belongs to User (creator)
    if (models.User) {
      SupplierEntry.belongsTo(models.User, {
        foreignKey: "created_by",
        as: "creator",
      });
    }

    // SupplierEntry belongs to Business
    if (models.Business) {
      SupplierEntry.belongsTo(models.Business, {
        foreignKey: "facilityId",
        targetKey: "id",
        as: "business",
      });
    }
  };

  attachBankAccountIdHooks(SupplierEntry);
  return SupplierEntry;
};
