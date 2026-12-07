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
      "sale_workflows",
      "idx_sw_facility_status_updated",
      "facility_id, status, updated_at",
    );
    await addIndex(
      queryInterface,
      "sale_workflows",
      "idx_sw_facility_status_created",
      "facility_id, status, created_at",
    );
    await addIndex(
      queryInterface,
      "customer_entries",
      "idx_ce_facility_type_created",
      "facilityId, type, created_at",
    );
    await addIndex(
      queryInterface,
      "supplier_entries",
      "idx_se_facility_type_created",
      "facilityId, type, created_at",
    );
    await addIndex(
      queryInterface,
      "cash_transfers",
      "idx_ct_facility_date",
      "facilityId, `date`",
    );
  },

  async down(queryInterface) {
    for (const [table, name] of [
      ["sale_workflows", "idx_sw_facility_status_updated"],
      ["sale_workflows", "idx_sw_facility_status_created"],
      ["customer_entries", "idx_ce_facility_type_created"],
      ["supplier_entries", "idx_se_facility_type_created"],
      ["cash_transfers", "idx_ct_facility_date"],
    ]) {
      const names = await indexNames(queryInterface, table);
      if (!names.has(name)) continue;
      await queryInterface.sequelize.query(
        `ALTER TABLE \`${table}\` DROP INDEX \`${name}\``,
      );
    }
  },
};
