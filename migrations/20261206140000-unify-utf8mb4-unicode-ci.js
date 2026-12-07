"use strict";

const fs = require("fs");
const path = require("path");

/**
 * Convert mixed latin1 / utf8 / utf8mb4_general_ci columns to
 * utf8mb4_unicode_ci so queries can compare columns with '='.
 */
module.exports = {
  async up(queryInterface) {
    const [[row]] = await queryInterface.sequelize.query(`
      SELECT COUNT(*) AS n
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND COLLATION_NAME IS NOT NULL
        AND COLLATION_NAME <> 'utf8mb4_unicode_ci'
        AND TABLE_NAME NOT IN (
          SELECT TABLE_NAME
          FROM information_schema.VIEWS
          WHERE TABLE_SCHEMA = DATABASE()
        )
    `);
    if (!Number(row.n)) return;

    const sqlPath = path.join(
      __dirname,
      "..",
      "scripts",
      "unify-utf8mb4-unicode-ci.sql",
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    // Skip the ALTER DATABASE line that hard-codes nexifour_db so this
    // migration works on any schema. Run remaining statements one by one.
    const statements = sql
      .split(/;\s*\n/)
      .map((s) => s.replace(/^--.*$/gm, "").trim())
      .filter((s) => s && !/^ALTER DATABASE/i.test(s));

    await queryInterface.sequelize.query(
      "ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    );
    for (const statement of statements) {
      await queryInterface.sequelize.query(statement);
    }
  },

  async down() {
    // Collation unification is not reversible without a prior dump.
  },
};
