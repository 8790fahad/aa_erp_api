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
    ...extra,
    set(value) {
      this.setDataValue("bank_account_id", toBankAccountId(value));
    },
  };
}

module.exports = { toBankAccountId, bankAccountIdField };
