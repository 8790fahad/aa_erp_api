"use strict";

async function indexNames(queryInterface, table) {
  const [rows] = await queryInterface.sequelize.query(
    `SHOW INDEX FROM \`${table}\``,
  );
  return new Set((rows || []).map((r) => String(r.Key_name || "")));
}

async function addIndex(queryInterface, table, name, columns) {
  const names = await indexNames(queryInterface, table);
  if (names.has(name)) return;
  await queryInterface.sequelize.query(
    `ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${columns})`,
  );
}

module.exports = {
  async up(queryInterface) {
    // Aging / settlement: GROUP BY reference_number filtered by type.
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_type_ref",
      "facility_id, type, reference_number",
    );
    // Monthly P&L aggregates: range on date, group by account + type.
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_date_code_type",
      "facility_id, transaction_date, account_code, type",
    );
  },

  async down(queryInterface) {
    for (const name of ["gl_facility_type_ref", "gl_facility_date_code_type"]) {
      const names = await indexNames(queryInterface, "general_ledger");
      if (!names.has(name)) continue;
      await queryInterface.sequelize.query(
        `ALTER TABLE \`general_ledger\` DROP INDEX \`${name}\``,
      );
    }
  },
};
