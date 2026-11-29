"use strict";

const { snapPurchaseUnitCost } = require("../src/utils/purchaseUnitCost");

/**
 * Store product cost correction schedule (Nov 2026).
 * VAT-split kobo was ROUND()ed to a whole naira (17,696, 12,225, 7,998)
 * and then copied on every transfer. Put the listed store/product lines
 * back to the purchase cost, snap nearby inbound leftovers to the product
 * card, and lift Dangote Salt / Rafa 22×162 cards to the schedule.
 * Sale-only lines are left as posted. Safe to run more than once.
 */
const PRODUCT_CARDS = [
  { sku: "P028", cost: 18000 },
  { sku: "P026", cost: 8000 },
];

const STORE_CORRECTIONS = [
  { branch: "A.P STORE", sku: "P010", from: 55000, to: 57000 },
  { branch: "GIDAN BANKI", sku: "P028", from: 17696, to: 18000 },
  { branch: "GIDAN BANKI", sku: "P002", from: 12225, to: 12300 },
  { branch: "GIDAN BANKI", sku: "P023", from: 9157, to: 8700 },
  { branch: "GIDAN IDI KANO", sku: "P026", from: 7998, to: 8000 },
  { branch: "GIDAN IDI KANO", sku: "P044", from: 8163, to: 7900 },
  { branch: "GIDAN KIFI", sku: "P028", from: 17696, to: 18000 },
  { branch: "GIDAN KIFI", sku: "P002", from: 12225, to: 12300 },
  { branch: "GIDAN KIFI", sku: "P026", from: 7998, to: 8000 },
  { branch: "JOGANA STORE", sku: "P003", from: 10562, to: 10500 },
];

function branchMatchSql(alias = "b") {
  return `UPPER(TRIM(${alias}.branch_name)) = :branch`;
}

async function applyStoreCorrection(seq, { branch, sku, from, to }) {
  const replacements = { branch, sku, from, to };

  await seq.query(
    `
    UPDATE store_entries se
    JOIN branches b
      ON b.id = se.branchId
    SET se.cost_price = :to
    WHERE se.product_id = :sku
      AND ${branchMatchSql("b")}
      AND se.cost_price > 0
      AND ABS(se.cost_price - :from) < 1.5
      AND ABS(se.cost_price - :to) > 0.001
    `,
    { replacements },
  );

  await seq.query(
    `
    UPDATE store_entries src
    JOIN store_entries dst
      ON CONVERT(src.reference_number USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(dst.reference_number USING utf8mb4) COLLATE utf8mb4_general_ci
     AND CONVERT(src.facilityId USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(dst.facilityId USING utf8mb4) COLLATE utf8mb4_general_ci
     AND CONVERT(src.product_id USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(dst.product_id USING utf8mb4) COLLATE utf8mb4_general_ci
    JOIN branches b
      ON b.id = dst.branchId
    SET src.cost_price = :to
    WHERE src.product_id = :sku
      AND ${branchMatchSql("b")}
      AND src.type = 'transfer'
      AND src.qty_out > 0
      AND dst.type = 'transfer'
      AND dst.qty_in > 0
      AND src.cost_price > 0
      AND ABS(src.cost_price - :from) < 1.5
      AND ABS(src.cost_price - :to) > 0.001
    `,
    { replacements },
  );

  await seq.query(
    `
    UPDATE goods_transfer_items i
    JOIN goods_transfers t
      ON t.id = i.transfer_id
    JOIN branches b
      ON b.id = t.destination_branch_id
    SET i.cost_price = :to
    WHERE i.product_id = :sku
      AND ${branchMatchSql("b")}
      AND i.cost_price > 0
      AND ABS(i.cost_price - :from) < 1.5
      AND ABS(i.cost_price - :to) > 0.001
    `,
    { replacements },
  );
}

async function selectRows(seq, sql) {
  const result = await seq.query(sql, {
    type: seq.QueryTypes ? seq.QueryTypes.SELECT : undefined,
  });
  if (Array.isArray(result) && Array.isArray(result[0])) return result[0];
  return result;
}

async function updateCostByIds(seq, table, byCost) {
  const chunkSize = 500;
  for (const [cost, ids] of byCost) {
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      if (!chunk.length) continue;
      await seq.query(
        `UPDATE ${table} SET cost_price = :cost WHERE id IN (${chunk.join(",")})`,
        { replacements: { cost: Number(cost) } },
      );
    }
  }
}

function groupSnappedIds(rows) {
  const byCost = new Map();
  for (const row of rows) {
    const snapped = snapPurchaseUnitCost(row.cost_price, row.list_cost);
    if (!(snapped > 0) || Math.abs(snapped - Number(row.cost_price)) < 0.001) {
      continue;
    }
    const key = String(snapped);
    if (!byCost.has(key)) byCost.set(key, []);
    byCost.get(key).push(Number(row.id));
  }
  return byCost;
}

async function snapInboundToProductCard(seq) {
  const rows = await selectRows(
    seq,
    `
    SELECT se.id, se.cost_price, p.cost_price AS list_cost
    FROM store_entries se
    INNER JOIN products p
      ON CONVERT(se.product_id USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(p.sku USING utf8mb4) COLLATE utf8mb4_general_ci
     AND CONVERT(se.facilityId USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(p.facility_id USING utf8mb4) COLLATE utf8mb4_general_ci
    WHERE se.qty_in > 0
      AND se.cost_price > 0
      AND p.cost_price > 0
      AND ABS(se.cost_price - p.cost_price) / p.cost_price <= 0.02
      AND ABS(se.cost_price - p.cost_price) > 0.001
    `,
  );
  await updateCostByIds(seq, "store_entries", groupSnappedIds(rows));

  const transferRows = await selectRows(
    seq,
    `
    SELECT i.id, i.cost_price, p.cost_price AS list_cost
    FROM goods_transfer_items i
    INNER JOIN goods_transfers t
      ON t.id = i.transfer_id
    INNER JOIN products p
      ON CONVERT(i.product_id USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(p.sku USING utf8mb4) COLLATE utf8mb4_general_ci
     AND CONVERT(t.facility_id USING utf8mb4) COLLATE utf8mb4_general_ci
       = CONVERT(p.facility_id USING utf8mb4) COLLATE utf8mb4_general_ci
    WHERE i.cost_price > 0
      AND p.cost_price > 0
      AND ABS(i.cost_price - p.cost_price) / p.cost_price <= 0.02
      AND ABS(i.cost_price - p.cost_price) > 0.001
    `,
  );
  await updateCostByIds(seq, "goods_transfer_items", groupSnappedIds(transferRows));
}

module.exports = {
  async up(queryInterface) {
    const seq = queryInterface.sequelize;

    for (const card of PRODUCT_CARDS) {
      await seq.query(
        `
        UPDATE products
        SET cost_price = :cost
        WHERE sku = :sku
          AND ABS(COALESCE(cost_price, 0) - :cost) > 0.001
        `,
        { replacements: card },
      );
    }

    await snapInboundToProductCard(seq);

    for (const row of STORE_CORRECTIONS) {
      await applyStoreCorrection(seq, row);
    }
  },

  async down() {
    // Previous leftover costs are not stored, so this data fix is not reversed.
  },
};
