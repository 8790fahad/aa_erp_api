"use strict";

const BANK_ID_TABLES = [
  "general_ledger",
  "customer_entries",
  "supplier_entries",
  "rebate_grants",
  "rebate_statuses",
];

async function tableExists(queryInterface, table) {
  const tables = await queryInterface.showAllTables();
  return tables
    .map((t) => (typeof t === "string" ? t : String(t.tableName || t)).toLowerCase())
    .includes(String(table).toLowerCase());
}

async function columnInfo(queryInterface, table, column) {
  const [rows] = await queryInterface.sequelize.query(
    `SELECT COLUMN_TYPE, IS_NULLABLE
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = :table
       AND COLUMN_NAME = :column
     LIMIT 1`,
    { replacements: { table, column } },
  );
  return rows[0] || null;
}

module.exports = {
  async up(queryInterface) {
    for (const table of BANK_ID_TABLES) {
      if (!(await tableExists(queryInterface, table))) continue;
      const col = await columnInfo(queryInterface, table, "bank_account_id");
      if (!col) continue;

      const nullable = String(col.IS_NULLABLE).toUpperCase() === "YES";
      const isString = /varchar|char|text/i.test(col.COLUMN_TYPE);
      const isInt = /int/i.test(col.COLUMN_TYPE);

      if (isString) {
        if (!nullable) {
          await queryInterface.sequelize.query(
            `ALTER TABLE \`${table}\`
             MODIFY bank_account_id ${col.COLUMN_TYPE} NULL`,
          );
        }
        await queryInterface.sequelize.query(
          `UPDATE \`${table}\`
           SET bank_account_id = NULL
           WHERE bank_account_id IS NULL
              OR TRIM(bank_account_id) = ''
              OR TRIM(bank_account_id) NOT REGEXP '^[0-9]+$'`,
        );
        await queryInterface.sequelize.query(
          `ALTER TABLE \`${table}\`
           MODIFY bank_account_id INT NULL`,
        );
        continue;
      }

      if (isInt && !nullable) {
        await queryInterface.sequelize.query(
          `ALTER TABLE \`${table}\`
           MODIFY bank_account_id INT NULL`,
        );
      }
    }
  },

  async down() {
    // Leave columns nullable; reversing would re-break empty-string writes.
  },
};
