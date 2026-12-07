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

async function columnType(queryInterface, table, column) {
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
      const col = await columnType(queryInterface, table, "bank_account_id");
      if (!col) continue;
      if (!/varchar|char|text/i.test(col.COLUMN_TYPE)) continue;

      await queryInterface.sequelize.query(
        `UPDATE \`${table}\`
         SET bank_account_id = NULL
         WHERE bank_account_id = ''`,
      );
      await queryInterface.sequelize.query(
        `ALTER TABLE \`${table}\`
         MODIFY bank_account_id INT NULL`,
      );
    }

    if (await tableExists(queryInterface, "sales")) {
      const col = await columnType(queryInterface, "sales", "productId");
      if (col && /unsigned/i.test(col.COLUMN_TYPE)) {
        await queryInterface.sequelize.query(
          `ALTER TABLE sales MODIFY productId INT NOT NULL`,
        );
      }
    }
  },

  async down(queryInterface) {
    for (const table of BANK_ID_TABLES) {
      if (!(await tableExists(queryInterface, table))) continue;
      const col = await columnType(queryInterface, table, "bank_account_id");
      if (!col || !/int/i.test(col.COLUMN_TYPE)) continue;
      await queryInterface.sequelize.query(
        `ALTER TABLE \`${table}\`
         MODIFY bank_account_id VARCHAR(100) NULL`,
      );
    }
  },
};
