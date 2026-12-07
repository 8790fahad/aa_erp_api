"use strict";

const db = require("../models");
const { sqlAs } = require("../utils/sqlCollate");

/** Store zones that count toward sellable / Make Sale stock (per branchId). */
const SELLABLE_ZONES = [
  "for sales",
  "for sale",
  "resalable",
  "finished good",
];

const zoneListSql = () =>
  SELLABLE_ZONES.map((z) => `'${z}'`).join(", ");

/** Zone filter on the generated column so idx_se_zone can be used. */
const zonePred = (alias = "se") =>
  `${alias}.branch_name_norm IN (${zoneListSql()})`;

const facilityEq = (col) => `${col} = :facilityId`;

const skuEqParam = (col) => `${col} = :sku`;

const skuInList = (col) => `${col} IN (:skus)`;

const branchFacilityJoin = `ON b.id = se.branchId
        AND (${sqlAs("b.facilityId")} = se.facilityId OR b.facilityId IS NULL)`;

const READY_CACHE_MS = 3000;
const readyInflight = new Map();
const readyCache = new Map();

function readyCacheKey({
  facilityId,
  allowSalesWithoutStock,
  search,
  limit,
  branchId,
}) {
  return [
    String(facilityId || ""),
    allowSalesWithoutStock ? "1" : "0",
    String(search || "").trim().toLowerCase(),
    String(limit || ""),
    String(branchId || ""),
  ].join("|");
}

function pruneReadyCache() {
  if (readyCache.size < 80) return;
  const now = Date.now();
  for (const [key, hit] of readyCache) {
    if (!hit || now > hit.expires) readyCache.delete(key);
  }
}

/**
 * Total sellable quantity for an SKU at a branch (or facility-wide when branchId is 0).
 * Matches sales_dep / Make Sale stock.
 */
async function getSellableQtyAtBranch({
  sku,
  facilityId,
  branchId,
  transaction,
}) {
  const parsedBranchId = parseInt(branchId, 10);
  const branchFilter =
    Number.isInteger(parsedBranchId) && parsedBranchId > 0
      ? `AND (
           se.branchId = :branchId
           OR (
             EXISTS (
               SELECT 1 FROM products p
                WHERE ${sqlAs("p.sku")} = se.product_id
                  AND ${sqlAs("p.facility_id")} = se.facilityId
                  AND p.item_type = 'By-Product'
             )
             AND (se.branchId = 0 OR se.branchId IS NULL)
           )
         )`
      : "";

  const rows = await db.sequelize.query(
    `SELECT IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0) AS balance
       FROM store_entries se
      WHERE ${skuEqParam("se.product_id")}
        AND ${facilityEq("se.facilityId")}
        AND ${zonePred("se")}
        ${branchFilter}`,
    {
      replacements: {
        sku: String(sku || "").trim(),
        facilityId: String(facilityId || "").trim(),
        ...(Number.isInteger(parsedBranchId) && parsedBranchId > 0
          ? { branchId: parsedBranchId }
          : {}),
      },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );
  return parseFloat(rows?.[0]?.balance || 0);
}

/**
 * Branches that hold sellable stock for an SKU (highest balance first).
 */
async function listSellableBranchesForSku({ sku, facilityId, transaction }) {
  const rows = await db.sequelize.query(
    `SELECT se.branchId AS branchId,
            IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0) AS balance,
            MAX(b.branch_name) AS branch_name
       FROM store_entries se
       LEFT JOIN branches b
         ${branchFacilityJoin}
      WHERE ${skuEqParam("se.product_id")}
        AND ${facilityEq("se.facilityId")}
        AND ${zonePred("se")}
        AND se.branchId IS NOT NULL
        AND se.branchId > 0
      GROUP BY se.branchId
     HAVING ABS(IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0)) > 0.0001
      ORDER BY balance DESC`,
    {
      replacements: {
        sku: String(sku || "").trim(),
        facilityId: String(facilityId || "").trim(),
      },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );
  return (rows || []).map((r) => ({
    branchId: parseInt(r.branchId, 10) || 0,
    balance: parseFloat(r.balance || 0),
    branch_name: r.branch_name || null,
  }));
}

function mapReadyRow(p, stock = {}) {
  const sku = String(p.sku || "");
  const selling = Number(p.selling_price || stock.selling_price || 0) || 0;
  const branchId = stock.branchId != null ? stock.branchId : p.branchId;
  return {
    sku,
    item_name: p.name || p.item_name,
    uom_category: `${p.category || ""} (${p.unit_of_measure || ""})`.trim(),
    uom: p.unit_of_measure,
    taxable: p.taxable,
    product_id: sku,
    facilityId: p.facility_id || p.facilityId,
    branchId,
    selling_price: selling,
    expiry_date: null,
    multiplier_type: stock.multiplier_type || null,
    multiplier_id: stock.multiplier_id || null,
    balance: Number(stock.balance || 0) || 0,
    unit_of_measure: p.unit_of_measure,
    branch_name: "for sales",
    daily_sales_limit: p.daily_sales_limit,
    weekly_sales_limit: p.weekly_sales_limit,
    monthly_sales_limit: p.monthly_sales_limit,
    sales_stopped: p.sales_stopped,
    location_name: stock.location_name || null,
    id: `${sku}-NULL-${stock.multiplier_id || "NULL"}-${selling}-${branchId || 0}`,
  };
}

async function queryMatchingProducts({ facilityId, rawQ, rowLimit }) {
  const limitSql = rowLimit ? `LIMIT ${rowLimit}` : "";
  return db.sequelize.query(
    `SELECT
        p.sku,
        p.name,
        p.category,
        p.unit_of_measure,
        p.taxable,
        p.facility_id,
        p.selling_price,
        p.daily_sales_limit,
        p.weekly_sales_limit,
        p.monthly_sales_limit,
        p.sales_stopped
       FROM products p
      WHERE ${facilityEq("p.facility_id")}
        AND p.status = 'Active'
        AND (p.sku LIKE :prefix OR p.sku LIKE :like OR p.name LIKE :like)
      ORDER BY p.name
      ${limitSql}`,
    {
      replacements: {
        facilityId: String(facilityId),
        prefix: `${rawQ}%`,
        like: `%${rawQ}%`,
      },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
}

async function queryStockForSkus({
  facilityId,
  skus,
  branchId,
}) {
  if (!skus.length) return [];
  const branchSql =
    branchId && String(branchId) !== "all" ? "AND se.branchId = :branchId" : "";
  return db.sequelize.query(
    `SELECT
        se.product_id AS sku,
        se.branchId AS branchId,
        se.multiplier_id AS multiplier_id,
        MAX(pm.multiplier_type) AS multiplier_type,
        MAX(b.branch_name) AS location_name,
        IFNULL(SUM(se.qty_in - se.qty_out), 0) AS balance
       FROM store_entries se
       LEFT JOIN product_multipliers pm ON se.multiplier_id = pm.id
       LEFT JOIN branches b
         ${branchFacilityJoin}
      WHERE ${facilityEq("se.facilityId")}
        AND ${skuInList("se.product_id")}
        AND ${zonePred("se")}
        AND se.branchId IS NOT NULL
        AND se.branchId > 0
        ${branchSql}
      GROUP BY se.product_id, se.branchId, se.multiplier_id`,
    {
      replacements: {
        facilityId: String(facilityId),
        skus,
        ...(branchId && String(branchId) !== "all" ? { branchId } : {}),
      },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
}

async function queryReadyForSales({
  facilityId,
  allowSalesWithoutStock = false,
  search = "",
  limit,
  branchId,
}) {
  const rawQ = String(search || "")
    .trim()
    .replace(/[%_\\]/g, "");
  if (rawQ && rawQ.length < 3) return [];
  const parsedLimit = parseInt(limit, 10);
  const rowLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 50)
      : rawQ
        ? 30
        : null;

  if (rawQ) {
    const products = await queryMatchingProducts({
      facilityId,
      rawQ,
      rowLimit: rowLimit || 50,
    });
    if (!products.length) return [];
    const skus = [
      ...new Set(products.map((p) => String(p.sku || "")).filter(Boolean)),
    ];
    const stockRows = await queryStockForSkus({
      facilityId,
      skus,
      branchId,
    });
    const stockBySku = new Map();
    for (const row of stockRows || []) {
      const key = String(row.sku);
      if (!stockBySku.has(key)) stockBySku.set(key, []);
      stockBySku.get(key).push(row);
    }

    const out = [];
    for (const product of products) {
      const lots = stockBySku.get(String(product.sku)) || [];
      if (lots.length) {
        for (const lot of lots) {
          if (!allowSalesWithoutStock && !(Number(lot.balance) > 0)) continue;
          out.push(mapReadyRow(product, lot));
        }
      } else if (allowSalesWithoutStock) {
        out.push(mapReadyRow(product));
      }
    }
    return rowLimit ? out.slice(0, rowLimit) : out;
  }

  const branchSql =
    branchId && String(branchId) !== "all" ? "AND se.branchId = :branchId" : "";
  const havingSql = allowSalesWithoutStock ? "" : "HAVING balance > 0";
  const limitSql = rowLimit ? `LIMIT ${rowLimit}` : "";

  return db.sequelize.query(
    `SELECT
      p.sku AS sku,
      p.name AS item_name,
      CONCAT(p.category, ' (', p.unit_of_measure, ')') AS uom_category,
      p.unit_of_measure AS uom,
      p.taxable AS taxable,
      p.sku AS product_id,
      p.facility_id AS facilityId,
      se.branchId AS branchId,
      COALESCE(p.selling_price, 0) AS selling_price,
      NULL AS expiry_date,
      pm.multiplier_type AS multiplier_type,
      se.multiplier_id AS multiplier_id,
      COALESCE(SUM(se.qty_in - se.qty_out), 0) AS balance,
      p.unit_of_measure AS unit_of_measure,
      'for sales' AS branch_name,
      p.daily_sales_limit,
      p.weekly_sales_limit,
      p.monthly_sales_limit,
      p.sales_stopped,
      b.branch_name AS location_name,
      CONCAT(
        p.sku,
        '-NULL-',
        COALESCE(se.multiplier_id, 'NULL'),
        '-',
        COALESCE(p.selling_price, 0),
        '-',
        COALESCE(se.branchId, 0)
      ) AS id
    FROM store_entries se
    INNER JOIN products p
      ON ${sqlAs("p.facility_id")} = se.facilityId
     AND p.status = 'Active'
     AND ${sqlAs("p.sku")} = se.product_id
    LEFT JOIN product_multipliers pm ON se.multiplier_id = pm.id
    LEFT JOIN branches b
      ${branchFacilityJoin}
    WHERE ${facilityEq("se.facilityId")}
      AND ${zonePred("se")}
      AND se.branchId IS NOT NULL
      AND se.branchId > 0
      ${branchSql}
    GROUP BY
      p.sku,
      se.multiplier_id,
      p.name,
      p.category,
      p.unit_of_measure,
      p.taxable,
      p.facility_id,
      p.selling_price,
      se.branchId,
      pm.multiplier_type,
      p.daily_sales_limit,
      p.weekly_sales_limit,
      p.monthly_sales_limit,
      p.sales_stopped,
      b.branch_name
    ${havingSql}
    ORDER BY COALESCE(b.branch_name, ''), p.name, se.branchId
    ${limitSql}`,
    {
      replacements: {
        facilityId: String(facilityId),
        ...(branchId && String(branchId) !== "all" ? { branchId } : {}),
      },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
}

/**
 * Sellable stock for New Invoice, scoped to one facility.
 * Coalesces identical in-flight requests so 3–5 parallel picker calls
 * share one query instead of each scanning store_entries.
 */
async function listReadyForSales(args) {
  const key = readyCacheKey(args);
  const cached = readyCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.rows;

  const pending = readyInflight.get(key);
  if (pending) return pending;

  const run = queryReadyForSales(args)
    .then((rows) => {
      readyCache.set(key, { rows, expires: Date.now() + READY_CACHE_MS });
      pruneReadyCache();
      readyInflight.delete(key);
      return rows;
    })
    .catch((err) => {
      readyInflight.delete(key);
      throw err;
    });

  readyInflight.set(key, run);
  return run;
}

/**
 * Sellable qty for many SKUs in one query. Key is `${sku}|${branchId}`.
 */
async function getSellableQtyMap({ facilityId, skus, transaction }) {
  const unique = [...new Set((skus || []).filter(Boolean).map(String))];
  const map = new Map();
  if (!unique.length || !facilityId) return map;

  const rows = await db.sequelize.query(
    `SELECT se.product_id AS sku,
            se.branchId AS branchId,
            IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0) AS balance
       FROM store_entries se
      WHERE ${skuInList("se.product_id")}
        AND ${facilityEq("se.facilityId")}
        AND ${zonePred("se")}
        AND se.branchId IS NOT NULL
        AND se.branchId > 0
      GROUP BY se.product_id, se.branchId`,
    {
      replacements: {
        skus: unique,
        facilityId: String(facilityId),
      },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );

  for (const row of rows || []) {
    map.set(
      `${row.sku}|${parseInt(row.branchId, 10) || 0}`,
      parseFloat(row.balance || 0) || 0,
    );
  }
  return map;
}

async function listSellableBalancesBySku({ facilityId, skus, transaction }) {
  const unique = [...new Set((skus || []).filter(Boolean).map(String))];
  if (!unique.length || !facilityId) return [];

  return db.sequelize.query(
    `SELECT
        se.product_id AS sku,
        se.branchId AS branch_id,
        COALESCE(NULLIF(TRIM(MAX(b.branch_name)), ''), 'Store') AS branch_name,
        IFNULL(SUM(se.qty_in - se.qty_out), 0) AS balance
       FROM store_entries se
       LEFT JOIN branches b
         ${branchFacilityJoin}
      WHERE ${skuInList("se.product_id")}
        AND ${facilityEq("se.facilityId")}
        AND ${zonePred("se")}
        AND se.branchId IS NOT NULL
        AND se.branchId > 0
      GROUP BY se.product_id, se.branchId
     HAVING ABS(IFNULL(SUM(se.qty_in - se.qty_out), 0)) > 0.0001
      ORDER BY balance DESC`,
    {
      replacements: {
        skus: unique,
        facilityId: String(facilityId),
      },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );
}

module.exports = {
  SELLABLE_ZONES,
  zonePred,
  getSellableQtyAtBranch,
  listSellableBranchesForSku,
  listReadyForSales,
  getSellableQtyMap,
  listSellableBalancesBySku,
};
