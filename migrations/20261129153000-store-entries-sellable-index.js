"use strict";

/**
 * Make sellable-stock lookups use indexes instead of CONVERT/COLLATE scans.
 * - branch_name_norm: LOWER(TRIM(branch_name)) so zone filters are sargable
 * - idx_se_sellable: (facilityId, product_id, branchId, id)
 * - idx_se_zone: (facilityId, branch_name_norm, product_id, branchId)
 */

async function indexNames(queryInterface, table) {
  const [rows] = await queryInterface.sequelize.query(
    `SHOW INDEX FROM \`${table}\``,
  );
  return new Set((rows || []).map((r) => String(r.Key_name || "")));
}

module.exports = {
  async up(queryInterface) {
    const table = await queryInterface
      .describeTable("store_entries")
      .catch(() => null);
    if (!table) return;

    if (!table.branch_name_norm) {
      await queryInterface.sequelize.query(`
        ALTER TABLE store_entries
          ADD COLUMN branch_name_norm VARCHAR(100)
          GENERATED ALWAYS AS (LOWER(TRIM(branch_name))) STORED
      `);
    }

    const names = await indexNames(queryInterface, "store_entries");
    if (!names.has("idx_se_sellable")) {
      await queryInterface.sequelize.query(`
        ALTER TABLE store_entries
          ADD INDEX idx_se_sellable (facilityId, product_id, branchId, id)
      `);
    }
    if (!names.has("idx_se_zone")) {
      await queryInterface.sequelize.query(`
        ALTER TABLE store_entries
          ADD INDEX idx_se_zone (facilityId, branch_name_norm, product_id, branchId)
      `);
    }
  },

  async down(queryInterface) {
    const table = await queryInterface
      .describeTable("store_entries")
      .catch(() => null);
    if (!table) return;

    const names = await indexNames(queryInterface, "store_entries");
    if (names.has("idx_se_zone")) {
      await queryInterface.sequelize.query(
        `ALTER TABLE store_entries DROP INDEX idx_se_zone`,
      );
    }
    if (names.has("idx_se_sellable")) {
      await queryInterface.sequelize.query(
        `ALTER TABLE store_entries DROP INDEX idx_se_sellable`,
      );
    }
    if (table.branch_name_norm) {
      await queryInterface.sequelize.query(
        `ALTER TABLE store_entries DROP COLUMN branch_name_norm`,
      );
    }
  },
};
