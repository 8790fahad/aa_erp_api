"use strict";

/**
 * Restate remaining inbound stock (and product card defaults) to the purchase
 * prices on the STORE PRODUCT COST CORRECTION SCHEDULE for Yammusa.
 * Sales (qty_out) lines are left as posted. Safe to run more than once.
 */

const FACILITY_ID = "094c6e1e-dd07-48c4-a344-6e9d58cd7861";

const STORE_COST_FIXES = [
  { branch: "A.P STORE", productId: "P010", cost: 57000 },
  { branch: "GIDAN BANKI", productId: "P028", cost: 18000 },
  { branch: "GIDAN BANKI", productId: "P002", cost: 12300 },
  { branch: "GIDAN IDI KANO", productId: "P026", cost: 8000 },
  { branch: "GIDAN KIFI", productId: "P028", cost: 18000 },
  { branch: "GIDAN KIFI", productId: "P002", cost: 12300 },
  { branch: "GIDAN KIFI", productId: "P003", cost: 11000 },
  { branch: "JOGANA STORE", productId: "P003", cost: 10500 },
  { branch: "KWANAR DANJA STORE", productId: "PROD-00384", cost: 13000, excludeSales: true },
  { branch: "KWANAR DANJA STORE", productId: "PROD-00381", cost: 15000, excludeSales: true },
  { branch: "SHATTEEMAH STORE", productId: "P013", cost: 12550, excludeSales: true },
];

const PRODUCT_CARD_COSTS = [
  { sku: "P010", cost: 57000 },
  { sku: "P028", cost: 18000 },
  { sku: "P002", cost: 12300 },
  { sku: "P023", cost: 8700 },
  { sku: "P026", cost: 8000 },
  { sku: "P044", cost: 7900 },
  { sku: "P003", cost: 11000 },
  { sku: "PROD-00384", cost: 13000 },
  { sku: "PROD-00381", cost: 15000 },
  { sku: "P013", cost: 12550 },
];

async function tableExists(queryInterface, table) {
  const tables = await queryInterface.showAllTables();
  return tables
    .map((t) => (typeof t === "string" ? t : String(t.tableName || t)).toLowerCase())
    .includes(String(table).toLowerCase());
}

module.exports = {
  async up(queryInterface) {
    const seq = queryInterface.sequelize;
    if (!(await tableExists(queryInterface, "store_entries"))) return;
    if (!(await tableExists(queryInterface, "branches"))) return;

    for (const fix of STORE_COST_FIXES) {
      const excludeSales = fix.excludeSales
        ? "AND se.type <> 'sales'"
        : "";
      await seq.query(
        `UPDATE store_entries se
         INNER JOIN branches br
           ON br.id = se.branchId
          AND br.facilityId = se.facilityId
         SET se.cost_price = :cost
         WHERE se.facilityId = :facilityId
           AND se.product_id = :productId
           AND se.qty_in > 0
           AND br.branch_name = :branch
           ${excludeSales}
           AND ABS(se.cost_price - :cost) > 0.5`,
        {
          replacements: {
            facilityId: FACILITY_ID,
            productId: fix.productId,
            branch: fix.branch,
            cost: fix.cost,
          },
        },
      );
    }

    if (!(await tableExists(queryInterface, "products"))) return;

    for (const row of PRODUCT_CARD_COSTS) {
      await seq.query(
        `UPDATE products
         SET cost_price = :cost
         WHERE facility_id = :facilityId
           AND sku = :sku
           AND ABS(COALESCE(cost_price, 0) - :cost) > 0.5`,
        {
          replacements: {
            facilityId: FACILITY_ID,
            sku: row.sku,
            cost: row.cost,
          },
        },
      );
    }
  },

  async down() {
    // Prior blended averages are not stored; data fix is not reversed.
  },
};
