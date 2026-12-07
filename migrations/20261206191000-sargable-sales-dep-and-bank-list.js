"use strict";

/**
 * Recreate the two views from the 45s slow-query capture so they can use
 * idx_se_zone / gl_facility_code_date instead of wrapping columns.
 */

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      CREATE OR REPLACE VIEW \`sales_dep\` AS
      WITH latest_prices AS (
        SELECT
          se.product_id AS product_id,
          se.facilityId AS facilityId,
          se.branchId AS branchId,
          se.selling_price AS selling_price,
          ROW_NUMBER() OVER (
            PARTITION BY se.product_id, se.facilityId, se.branchId
            ORDER BY se.id DESC
          ) AS rn
        FROM store_entries se
        WHERE se.branch_name_norm IN (
          'for sales', 'for sale', 'resalable', 'finished good'
        )
      )
      SELECT
        p.sku AS sku,
        p.name AS item_name,
        CONCAT(p.category, ' (', p.unit_of_measure, ')') AS uom_category,
        p.unit_of_measure AS uom,
        p.taxable AS taxable,
        COALESCE(se.product_id, p.sku) AS product_id,
        COALESCE(se.facilityId, p.facility_id) AS facilityId,
        COALESCE(p.selling_price, lp.selling_price, 0) AS selling_price,
        CAST(NULL AS DATE) AS expiry_date,
        COALESCE(pm.multiplier_type) AS multiplier_type,
        se.multiplier_id AS multiplier_id,
        COALESCE(SUM(se.qty_in - se.qty_out), 0) AS balance,
        p.unit_of_measure AS unit_of_measure,
        'for sales' AS branch_name,
        se.branchId AS branchId
      FROM products p
      LEFT JOIN store_entries se
        ON se.product_id = p.sku
       AND se.facilityId = p.facility_id
       AND se.branch_name_norm IN (
         'for sales', 'for sale', 'resalable', 'finished good'
       )
      LEFT JOIN product_multipliers pm ON se.multiplier_id = pm.id
      LEFT JOIN latest_prices lp
        ON lp.product_id = p.sku
       AND lp.facilityId = p.facility_id
       AND lp.branchId <=> se.branchId
       AND lp.rn = 1
      WHERE p.status = 'Active'
      GROUP BY
        p.sku,
        se.product_id,
        se.multiplier_id,
        p.name,
        p.category,
        p.unit_of_measure,
        p.taxable,
        p.facility_id,
        p.selling_price,
        se.facilityId,
        se.branchId,
        lp.selling_price,
        pm.multiplier_type
      ORDER BY p.name, se.branchId
    `);

    await queryInterface.sequelize.query(`
      CREATE OR REPLACE VIEW \`bank_list_data\` AS
      SELECT
        ba.id AS id,
        ba.account_name AS account_name,
        ba.account_number AS account_number,
        ba.bank_code AS bank_code,
        ba.account_bank_type AS account_bank_type,
        ba.head AS account_code,
        ba.facility_id AS facility_id,
        ba.currency AS currency,
        ba.status AS status,
        (
          SELECT COALESCE(SUM(gl.dr), 0) - COALESCE(SUM(gl.cr), 0)
          FROM general_ledger gl
          WHERE gl.facility_id = ba.facility_id
            AND gl.account_code = ba.head
        ) AS balance
      FROM bank_accounts ba
    `);
  },

  async down() {
    // Views stay; the prior definitions were the slow ones.
  },
};
