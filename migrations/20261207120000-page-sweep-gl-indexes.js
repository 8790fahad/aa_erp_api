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
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_type_date",
      "facility_id, type, transaction_date",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_type_txnref",
      "facility_id, type, transaction_ref",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_type_ref",
      "facility_id, type, reference_number",
    );
  },

  async down(queryInterface) {
    for (const name of [
      "gl_facility_type_date",
      "gl_facility_type_txnref",
      "gl_facility_type_ref",
    ]) {
      const names = await indexNames(queryInterface, "general_ledger");
      if (!names.has(name)) continue;
      await queryInterface.sequelize.query(
        `ALTER TABLE \`general_ledger\` DROP INDEX \`${name}\``,
      );
    }
  },
};
