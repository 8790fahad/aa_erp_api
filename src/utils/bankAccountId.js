"use strict";

/**
 * customer_entries.bank_account_id (and related tables) are INT.
 * Callers often pass "" for cash / sales / tax lines; MySQL strict mode
 * rejects that with "Incorrect integer value: ''".
 */
function toBankAccountId(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Math.trunc(value);
  }
  const s = String(value).trim();
  if (!s) return null;
  if (!/^-?\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

function bankAccountIdField(DataTypes, extra = {}) {
  return {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
    ...extra,
    set(value) {
      this.setDataValue("bank_account_id", toBankAccountId(value));
    },
  };
}

/** Sequelize can bind INTEGER null as ''. Drop the column from INSERT/UPDATE. */
function sanitizeBankAccountIdInstance(instance) {
  if (!instance || typeof instance.getDataValue !== "function") {
    if (instance && Object.prototype.hasOwnProperty.call(instance, "bank_account_id")) {
      instance.bank_account_id = toBankAccountId(instance.bank_account_id);
    }
    return;
  }
  const n = toBankAccountId(instance.getDataValue("bank_account_id"));
  if (n == null) {
    instance.setDataValue("bank_account_id", null);
    if (instance.dataValues) delete instance.dataValues.bank_account_id;
    if (typeof instance.changed === "function") {
      instance.changed("bank_account_id", false);
    }
  } else {
    instance.setDataValue("bank_account_id", n);
  }
}

function attachBankAccountIdHooks(model) {
  if (!model || typeof model.addHook !== "function") return model;
  const bulk = (rows) => (rows || []).forEach(sanitizeBankAccountIdInstance);
  model.addHook("beforeValidate", sanitizeBankAccountIdInstance);
  model.addHook("beforeCreate", sanitizeBankAccountIdInstance);
  model.addHook("beforeUpdate", sanitizeBankAccountIdInstance);
  model.addHook("beforeBulkCreate", bulk);
  model.addHook("beforeBulkUpdate", bulk);
  return model;
}

module.exports = {
  toBankAccountId,
  bankAccountIdField,
  attachBankAccountIdHooks,
  sanitizeBankAccountIdInstance,
};
