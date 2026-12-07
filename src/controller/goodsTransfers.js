"use strict";

const { v4: uuidv4 } = require("uuid");
const moment = require("moment");
const db = require("../models");
const inventoryCtrl = require("./inventory");
const { STORE_ENTRY_TYPE } = require("../constants/storeEntryTypes");
const { snapPurchaseUnitCost } = require("../utils/purchaseUnitCost");
const { notifyWorkflowPosting, WORKFLOW_NEXT } = require("../services/workflowMail");
const { sqlEq: skuEq } = require("../utils/sqlCollate");

/**
 * Goods Transfer flow:
 *   POST /api/v1/goods-transfers              → create pending request
 *   GET  /api/v1/goods-transfers              → list (status filter optional)
 *   GET  /api/v1/goods-transfers/:id          → header + items
 *   POST /api/v1/goods-transfers/:id/approve  → validate stock, move it,
 *                                               mark approved
 *   POST /api/v1/goods-transfers/:id/reject   → mark rejected (no stock move)
 *
 * Inventory model
 *   The transfer takes sellable items (Finished Good / Resalable / By-Product)
 *   from the source branch and drops them into the destination branch.
 *   At approval we write two store_entries per line:
 *     - qty_out @ source_branch_id     (branch_name='for sales')
 *     - qty_in  @ destination_branch_id (branch_name='for sales')
 *   The pending state never touches store_entries.
 */

const ZONE = "for sales";
const SELLABLE_ZONES = ["for sales", "for sale"];

const userDisplayName = (user) => {
  if (!user) return "User";
  const fullname = user.fullname || `${user.firstname || ""} ${user.lastname || ""}`.trim();
  const display = fullname || user.username || user.email || "User";
  return user.role ? `${display} (${user.role})` : display;
};

// Compute available qty at branch X for an SKU (sellable zone: for sales).
// By-Product rows often have branchId 0 when posted from production — include
// those at the source branch so approvers see the real transferable balance.
// When expiryDate is set, only that lot is counted (keeps transfer on one lot).
async function getAvailableQty({
  sku,
  facilityId,
  branchId,
  expiryDate = null,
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
                WHERE ${skuEq("p.sku", "se.product_id")}
                  AND ${skuEq("p.facility_id", "se.facilityId")}
                  AND p.item_type = 'By-Product'
             )
             AND (se.branchId = 0 OR se.branchId IS NULL)
           )
         )`
      : "";

  let expiryFilter = "";
  const replacements = {
    sku,
    facilityId,
    ...(Number.isInteger(parsedBranchId) && parsedBranchId > 0
      ? { branchId: parsedBranchId }
      : {}),
  };
  if (expiryDate) {
    expiryFilter = "AND DATE(se.expiry_date) = DATE(:expiryDate)";
    replacements.expiryDate = expiryDate;
  }

  const zoneList = SELLABLE_ZONES.map((z) => `'${z}'`).join(", ");
  const rows = await db.sequelize.query(
    `SELECT IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0) AS balance
       FROM store_entries se
      WHERE se.product_id = :sku
        AND se.facilityId = :facilityId
        AND se.branch_name_norm IN (${zoneList})
        ${branchFilter}
        ${expiryFilter}`,
    {
      replacements,
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    }
  );
  return parseFloat(rows?.[0]?.balance || 0);
}

/** Prefer dated lot expiry when the transfer line did not carry one. */
async function resolveExpiryForTransfer({
  sku,
  facilityId,
  branchId,
  preferredExpiry,
  qty,
  transaction,
}) {
  if (
    preferredExpiry &&
    preferredExpiry !== "0000-00-00" &&
    preferredExpiry !== "1111-11-11"
  ) {
    return moment(preferredExpiry).format("YYYY-MM-DD");
  }

  const parsedBranchId = parseInt(branchId, 10);
  const zoneList = SELLABLE_ZONES.map((z) => `'${z}'`).join(", ");
  const rows = await db.sequelize.query(
    `SELECT
        CASE
          WHEN se.expiry_date IS NULL
            OR se.expiry_date <= '2000-01-01'
            OR se.expiry_date = '1111-11-11'
          THEN NULL
          ELSE DATE(se.expiry_date)
        END AS expiry_day,
        IFNULL(SUM(se.qty_in) - SUM(se.qty_out), 0) AS balance
       FROM store_entries se
      WHERE se.product_id = :sku
        AND se.facilityId = :facilityId
        AND se.branch_name_norm IN (${zoneList})
        AND se.branchId = :branchId
      GROUP BY expiry_day
     HAVING balance > 0.000001
      ORDER BY
        CASE WHEN expiry_day IS NULL THEN 1 ELSE 0 END,
        expiry_day ASC`,
    {
      replacements: {
        sku,
        facilityId,
        branchId: Number.isInteger(parsedBranchId) ? parsedBranchId : 0,
      },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    }
  );

  const need = parseFloat(qty) || 0;
  const dated = (rows || []).find(
    (r) => r.expiry_day && parseFloat(r.balance) + 1e-6 >= need
  );
  if (dated?.expiry_day) {
    return moment(dated.expiry_day).format("YYYY-MM-DD");
  }
  const anyDated = (rows || []).find((r) => r.expiry_day);
  if (anyDated?.expiry_day) {
    return moment(anyDated.expiry_day).format("YYYY-MM-DD");
  }
  return null;
}

function valuationMethodKey(invEvM) {
  return inventoryCtrl.mapValuationMethodKey
    ? inventoryCtrl.mapValuationMethodKey(invEvM)
    : invEvM === "Weighted Average Cost"
      ? "WAC"
      : invEvM;
}

/**
 * Remaining receipt layers at the source store, oldest first.
 * Transfers must carry these purchase amounts. Company-wide AVCO must not
 * become a new batch cost at the destination.
 */
async function remainingReceiptLayersAtBranch({
  sku,
  facilityId,
  branchId,
  transaction = null,
}) {
  const parsedBranchId = parseInt(branchId, 10);
  if (!sku || !facilityId || !Number.isInteger(parsedBranchId) || parsedBranchId <= 0) {
    return [];
  }
  const rows = await db.sequelize.query(
    `SELECT
       COALESCE(se.qty_in, 0) AS qty_in,
       COALESCE(se.qty_out, 0) AS qty_out,
       se.cost_price,
       se.expiry_date
     FROM store_entries se
     WHERE se.product_id = :sku
       AND se.facilityId = :facilityId
       AND se.branchId = :branchId
     ORDER BY
       COALESCE(se.receive_date, DATE(se.createdAt)) ASC,
       se.id ASC`,
    {
      replacements: { sku, facilityId, branchId: parsedBranchId },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );
  const layers = [];
  for (const row of rows) {
    const qtyIn = Number(row.qty_in) || 0;
    const qtyOut = Number(row.qty_out) || 0;
    const cost = Number(row.cost_price) || 0;
    if (qtyIn > 0) {
      layers.push({
        qty: qtyIn,
        cost,
        expiry: row.expiry_date || null,
      });
    }
    if (qtyOut > 0) {
      let left = qtyOut;
      for (const layer of layers) {
        if (left <= 0) break;
        if (layer.qty <= 0) continue;
        const take = Math.min(layer.qty, left);
        layer.qty -= take;
        left -= take;
      }
    }
  }
  return layers.filter((layer) => layer.qty > 0.0001 && layer.cost > 0);
}

function consumeReceiptLayers(layers, qty) {
  const chunks = [];
  let left = Number(qty) || 0;
  for (const layer of layers) {
    if (left <= 0) break;
    if (layer.qty <= 0) continue;
    const take = Math.min(layer.qty, left);
    chunks.push({
      qty: take,
      cost: Number(layer.cost.toFixed(2)),
      expiry: layer.expiry,
    });
    layer.qty -= take;
    left -= take;
  }
  return { chunks, leftover: left };
}

/**
 * Fallback only when the source store has no remaining receipt cost.
 */
async function resolveUnitCostForTransfer({
  sku,
  facilityId,
  methodKey,
  expiry = null,
  batchId = null,
  transaction = null,
}) {
  const quote = await inventoryCtrl.getCurrentUnitCost(
    sku,
    facilityId,
    methodKey,
    methodKey === "BATCH"
      ? { expiry, batchId, transaction }
      : { transaction },
  );
  const valuedNet = Number(quote?.calculatedCostPrice) || 0;
  const valuedVat = Number(quote?.vatPerUnit) || 0;
  if (valuedVat > 0) {
    return Number((valuedNet + valuedVat).toFixed(2));
  }
  return valuedNet;
}

// ---------------------------------------------------------------------------
// CREATE
// ---------------------------------------------------------------------------
exports.createGoodsTransfer = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      transfer_no,
      transfer_date,
      source_branch_id,
      destination_branch_id,
      notes,
      items,
    } = req.body;

    if (!facilityId) {
      await t.rollback();
      return res.status(400).json({ success: false, message: "facilityId is required" });
    }
    if (!source_branch_id || !destination_branch_id) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "source_branch_id and destination_branch_id are required",
      });
    }
    if (parseInt(source_branch_id, 10) === parseInt(destination_branch_id, 10)) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "Source and destination branch cannot be the same",
      });
    }
    if (!Array.isArray(items) || items.length === 0) {
      await t.rollback();
      return res.status(400).json({ success: false, message: "At least one item is required" });
    }

    // Validate both branches actually belong to the facility.
    const branchRows = await db.Branch.findAll({
      where: {
        id: [parseInt(source_branch_id, 10), parseInt(destination_branch_id, 10)],
        facilityId,
      },
      transaction: t,
    });
    if (branchRows.length < 2) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "Source or destination branch does not belong to this facility",
      });
    }

    // Validate every line: needs product_id + positive quantity. Stock is NOT
    // reserved here — only checked at approval time so concurrent transfers
    // can be queued.
    for (const it of items) {
      if (!it.product_id) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: "Each item must have a product_id",
        });
      }
      const qty = parseFloat(it.quantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: `Invalid quantity for ${it.item_name || it.product_id}`,
        });
      }
    }

    const id = uuidv4();
    const transferNo =
      transfer_no ||
      `TRF-${moment().format("YYYY")}-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;
    const date = transfer_date
      ? moment(transfer_date).format("YYYY-MM-DD")
      : moment().format("YYYY-MM-DD");

    const initiatedBy = req.user?.id || req.body.initiated_by || null;
    const initiatedByName =
      req.body.initiated_by_name || userDisplayName(req.user) || null;

    await db.GoodsTransfer.create(
      {
        id,
        transfer_no: transferNo,
        facility_id: facilityId,
        source_branch_id: parseInt(source_branch_id, 10),
        destination_branch_id: parseInt(destination_branch_id, 10),
        transfer_date: date,
        status: "pending",
        notes: notes || null,
        initiated_by: initiatedBy,
        initiated_by_name: initiatedByName,
      },
      { transaction: t }
    );

    // Persist all line items
    const itemRows = items.map((it) => ({
      transfer_id: id,
      product_id: String(it.product_id),
      item_name: it.item_name || null,
      quantity: parseFloat(it.quantity),
      unit_of_measure: it.unit_of_measure || it.uom || "Pcs",
      cost_price: it.cost_price != null ? parseFloat(it.cost_price) : it.cost != null ? parseFloat(it.cost) : null,
      selling_price: it.selling_price != null ? parseFloat(it.selling_price) : it.price != null ? parseFloat(it.price) : null,
      mark_up: it.mark_up != null ? parseFloat(it.mark_up) : it.markup != null ? parseFloat(it.markup) : null,
      expiry_date:
        it.expiry_date && it.expiry_date !== "0000-00-00" && it.expiry_date !== "1111-11-11"
          ? moment(it.expiry_date).format("YYYY-MM-DD")
          : null,
      supplier_code: it.supplier_code || null,
      supplier_name: it.supplier_name || it.supplierName || null,
      from_qty_snapshot:
        it.from_qty_snapshot != null
          ? parseFloat(it.from_qty_snapshot)
          : it.from_qty != null
            ? parseFloat(it.from_qty)
            : null,
    }));

    await db.GoodsTransferItem.bulkCreate(itemRows, { transaction: t });

    await t.commit();

    void notifyWorkflowPosting({
      facilityId,
      actorUserId: initiatedBy,
      documentId: transferNo,
      documentType: "Goods transfer",
      eventLabel: "created",
      nextStep: WORKFLOW_NEXT.goodsTransferApproval,
      details: [
        ["Transfer no", transferNo],
        ["Source branch", source_branch_id],
        ["Destination branch", destination_branch_id],
        ["Date", date],
        ["Notes", notes],
      ],
    });

    return res.status(201).json({
      success: true,
      message: "Goods transfer request submitted",
      data: { id, transfer_no: transferNo },
    });
  } catch (error) {
    await t.rollback();
    console.error("createGoodsTransfer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create goods transfer",
      error: error.message,
    });
  }
};

// ---------------------------------------------------------------------------
// LIST
// ---------------------------------------------------------------------------
exports.listGoodsTransfers = async (req, res) => {
  try {
    const { facilityId, status, branchId, branchIds, from, to } = req.query;
    if (!facilityId) {
      return res.status(400).json({ success: false, message: "facilityId is required" });
    }

    const replacements = { facilityId };

    // Optional date range filter (inclusive) on the transfer date.
    let dateFilter = "";
    if (from) {
      dateFilter += " AND DATE(gt.transfer_date) >= :from";
      replacements.from = from;
    }
    if (to) {
      dateFilter += " AND DATE(gt.transfer_date) <= :to";
      replacements.to = to;
    }
    let statusFilter = "";
    if (status && status !== "all") {
      // Comma-separated statuses ("pending,approved") allowed
      const statuses = String(status)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (statuses.length === 1) {
        statusFilter = "AND gt.status = :status";
        replacements.status = statuses[0];
      } else if (statuses.length > 1) {
        statusFilter = `AND gt.status IN (${statuses
          .map((_, i) => `:status_${i}`)
          .join(",")})`;
        statuses.forEach((s, i) => {
          replacements[`status_${i}`] = s;
        });
      }
    }

    let branchFilter = "";
    // Multiple branches (user's assigned branch access) — show transfers where
    // either the source or destination is one of the user's branches.
    const parsedBranchIds = String(branchIds || "")
      .split(",")
      .map((b) => parseInt(b, 10))
      .filter((b) => Number.isInteger(b));
    if (parsedBranchIds.length > 0) {
      const placeholders = parsedBranchIds.map((_, i) => `:branch_${i}`).join(",");
      branchFilter = `AND (gt.source_branch_id IN (${placeholders}) OR gt.destination_branch_id IN (${placeholders}))`;
      parsedBranchIds.forEach((b, i) => {
        replacements[`branch_${i}`] = b;
      });
    } else if (branchId && !Number.isNaN(parseInt(branchId, 10))) {
      branchFilter =
        "AND (gt.source_branch_id = :branchId OR gt.destination_branch_id = :branchId)";
      replacements.branchId = parseInt(branchId, 10);
    }

    // Optional explicit From / To location filters (AND with access filter).
    const sourceBranchId = parseInt(req.query.sourceBranchId, 10);
    const destinationBranchId = parseInt(req.query.destinationBranchId, 10);
    if (Number.isInteger(sourceBranchId)) {
      branchFilter += " AND gt.source_branch_id = :sourceBranchId";
      replacements.sourceBranchId = sourceBranchId;
    }
    if (Number.isInteger(destinationBranchId)) {
      branchFilter += " AND gt.destination_branch_id = :destinationBranchId";
      replacements.destinationBranchId = destinationBranchId;
    }

    const transfers = await db.sequelize.query(
      `SELECT
          gt.*,
          src.branch_name AS source_branch_name,
          dst.branch_name AS destination_branch_name
         FROM goods_transfers gt
         LEFT JOIN branches src ON src.id = gt.source_branch_id
         LEFT JOIN branches dst ON dst.id = gt.destination_branch_id
        WHERE gt.facility_id = :facilityId
          ${statusFilter}
          ${branchFilter}
          ${dateFilter}
        ORDER BY gt.created_at DESC`,
      { replacements, type: db.sequelize.QueryTypes.SELECT }
    );

    if (transfers.length === 0) {
      return res.status(200).json({ success: true, results: [], count: 0 });
    }

    const ids = transfers.map((t) => t.id);
    const items = await db.sequelize.query(
      `SELECT gti.*, p.name AS product_name, p.unit_of_measure AS product_uom
         FROM goods_transfer_items gti
         INNER JOIN goods_transfers gt ON gt.id = gti.transfer_id
         LEFT JOIN products p
           ON ${skuEq("p.sku", "gti.product_id")}
          AND ${skuEq("p.facility_id", "gt.facility_id")}
        WHERE gti.transfer_id IN (:ids)
          AND gt.facility_id = :facilityId`,
      {
        replacements: { ids, facilityId },
        type: db.sequelize.QueryTypes.SELECT,
      }
    );

    const grouped = items.reduce((acc, row) => {
      (acc[row.transfer_id] = acc[row.transfer_id] || []).push(row);
      return acc;
    }, {});

    const results = transfers.map((t) => ({ ...t, items: grouped[t.id] || [] }));

    // Attach live available stock (at the source branch) for pending transfers.
    // Unit cost is resolved only on approve (see approveGoodsTransfer).
    await Promise.all(
      results
        .filter((t) => t.status === "pending")
        .map(async (t) => {
          await Promise.all(
            (t.items || []).map(async (it) => {
              it.available_qty = await getAvailableQty({
                sku: it.product_id,
                facilityId,
                branchId: t.source_branch_id,
              });
            })
          );
        })
    );

    return res.status(200).json({
      success: true,
      results,
      count: results.length,
    });
  } catch (error) {
    console.error("listGoodsTransfers error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to list goods transfers",
      error: error.message,
    });
  }
};

// ---------------------------------------------------------------------------
// GET ONE
// ---------------------------------------------------------------------------
exports.getGoodsTransferById = async (req, res) => {
  try {
    const { id } = req.params;
    const { facilityId } = req.query;
    if (!id || !facilityId) {
      return res.status(400).json({
        success: false,
        message: "id and facilityId are required",
      });
    }

    const [header] = await db.sequelize.query(
      `SELECT
          gt.*,
          src.branch_name AS source_branch_name,
          dst.branch_name AS destination_branch_name
         FROM goods_transfers gt
         LEFT JOIN branches src ON src.id = gt.source_branch_id
         LEFT JOIN branches dst ON dst.id = gt.destination_branch_id
        WHERE gt.id = :id AND gt.facility_id = :facilityId`,
      {
        replacements: { id, facilityId },
        type: db.sequelize.QueryTypes.SELECT,
      }
    );

    if (!header) {
      return res.status(404).json({ success: false, message: "Transfer not found" });
    }

    const items = await db.sequelize.query(
      `SELECT gti.*, p.name AS product_name, p.unit_of_measure AS product_uom
         FROM goods_transfer_items gti
         INNER JOIN goods_transfers gt
           ON gt.id = gti.transfer_id
          AND gt.facility_id = :facilityId
         LEFT JOIN products p
           ON ${skuEq("p.sku", "gti.product_id")}
          AND ${skuEq("p.facility_id", "gt.facility_id")}
        WHERE gti.transfer_id = :id`,
      {
        replacements: { id, facilityId },
        type: db.sequelize.QueryTypes.SELECT,
      }
    );

    return res.status(200).json({
      success: true,
      data: { ...header, items },
    });
  } catch (error) {
    console.error("getGoodsTransferById error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch transfer",
      error: error.message,
    });
  }
};

// ---------------------------------------------------------------------------
// APPROVE
// ---------------------------------------------------------------------------
exports.approveGoodsTransfer = async (req, res) => {
  const t = await db.sequelize.transaction();
  try {
    const { id } = req.params;
    const {
      facilityId,
      approvedBy,
      approvedByName,
      approval_date,
      items: approvedItemsInput,
    } = req.body;

    // Map of GoodsTransferItem id -> approved quantity (optional override).
    const approvedQtyById = {};
    if (Array.isArray(approvedItemsInput)) {
      approvedItemsInput.forEach((row) => {
        if (row && row.id != null) {
          const q = parseFloat(row.quantity);
          if (!Number.isNaN(q)) approvedQtyById[String(row.id)] = q;
        }
      });
    }

    if (!id || !facilityId) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "id and facilityId are required",
      });
    }

    const transfer = await db.GoodsTransfer.findOne({
      where: { id, facility_id: facilityId },
      transaction: t,
    });

    if (!transfer) {
      await t.rollback();
      return res.status(404).json({ success: false, message: "Transfer not found" });
    }

    if (transfer.status !== "pending") {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot approve a transfer in status '${transfer.status}'`,
      });
    }

    const items = await db.GoodsTransferItem.findAll({
      where: { transfer_id: id },
      transaction: t,
    });

    if (items.length === 0) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "Transfer has no items",
      });
    }

    // Resolve the approved quantity per line (defaults to the requested qty,
    // never exceeds what was requested).
    const effectiveQtyByLineId = {};
    for (const line of items) {
      const requested = parseFloat(line.quantity) || 0;
      let approved =
        approvedQtyById[String(line.id)] !== undefined
          ? approvedQtyById[String(line.id)]
          : requested;
      if (Number.isNaN(approved) || approved < 0) approved = 0;
      if (approved > requested) approved = requested;
      effectiveQtyByLineId[String(line.id)] = approved;
    }

    // At least one line must have an approved quantity > 0.
    const totalApproved = Object.values(effectiveQtyByLineId).reduce(
      (s, q) => s + q,
      0
    );
    if (totalApproved <= 0) {
      await t.rollback();
      return res.status(400).json({
        success: false,
        message: "Approved quantity must be greater than 0 for at least one item",
      });
    }

    // Stock validation pass — fail fast if any single line is short.
    for (const line of items) {
      const need = effectiveQtyByLineId[String(line.id)];
      if (need <= 0) continue;
      const lineExpiry =
        line.expiry_date &&
        line.expiry_date !== "0000-00-00" &&
        line.expiry_date !== "1111-11-11"
          ? moment(line.expiry_date).format("YYYY-MM-DD")
          : null;
      const available = await getAvailableQty({
        sku: line.product_id,
        facilityId,
        branchId: transfer.source_branch_id,
        expiryDate: lineExpiry,
        transaction: t,
      });
      if (available + 1e-6 < need) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for ${line.item_name || line.product_id}${
            lineExpiry ? ` (expiry ${lineExpiry})` : ""
          } at source branch (available ${available}, approved ${need})`,
        });
      }
    }

    const approvalDate = approval_date
      ? moment(approval_date).format("YYYY-MM-DD")
      : moment().format("YYYY-MM-DD");
    const approvedAt = moment().format("YYYY-MM-DD HH:mm:ss");
    const approver = approvedBy || req.user?.id || null;
    const approverName = approvedByName || userDisplayName(req.user) || null;
    const referenceNo = `GT-${transfer.transfer_no}`;

    const business = await db.business.findOne({
      where: { id: facilityId },
      attributes: ["inv_ev_m"],
      raw: true,
      transaction: t,
    });
    const methodKey = valuationMethodKey(business?.inv_ev_m);

    // Move stock per item: qty_out @ source, qty_in @ destination.
    for (const line of items) {
      const sku = line.product_id;
      const qty = effectiveQtyByLineId[String(line.id)];
      if (qty <= 0) continue;

      const product = await db.Product.findOne({
        where: { sku, facility_id: facilityId },
        attributes: ["selling_price", "cost_price"],
        transaction: t,
      });

      const expiryDate = await resolveExpiryForTransfer({
        sku,
        facilityId,
        branchId: transfer.source_branch_id,
        preferredExpiry: line.expiry_date,
        qty,
        transaction: t,
      });

      const sourceLayers = await remainingReceiptLayersAtBranch({
        sku,
        facilityId,
        branchId: transfer.source_branch_id,
        transaction: t,
      });
      const { chunks, leftover } = consumeReceiptLayers(sourceLayers, qty);
      let fallbackCost = 0;
      if (leftover > 0.0001 || chunks.length === 0) {
        fallbackCost = snapPurchaseUnitCost(
          await resolveUnitCostForTransfer({
            sku,
            facilityId,
            methodKey,
            expiry: expiryDate || line.expiry_date,
            batchId: line.batch_id || line.batch_no,
            transaction: t,
          }),
          product?.cost_price,
        );
        if (leftover > 0.0001) {
          chunks.push({
            qty: leftover,
            cost: fallbackCost,
            expiry: expiryDate,
          });
        } else if (chunks.length === 0 && fallbackCost > 0) {
          chunks.push({
            qty,
            cost: fallbackCost,
            expiry: expiryDate,
          });
        }
      }
      if (!chunks.length || chunks.some((chunk) => !(chunk.cost > 0))) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: `Could not determine inventory valuation cost for ${line.item_name || sku}. Ensure stock has been received with a cost price.`,
        });
      }

      const lineCost =
        chunks.reduce((sum, chunk) => sum + chunk.qty * chunk.cost, 0) / qty;
      const sell =
        line.selling_price != null && parseFloat(line.selling_price) > 0
          ? parseFloat(line.selling_price)
          : parseFloat(product?.selling_price) || lineCost;

      // Persist approved qty, source receipt cost, and resolved expiry.
      line.quantity = qty;
      line.cost_price = Number(lineCost.toFixed(2));
      if (!line.selling_price || parseFloat(line.selling_price) <= 0) {
        line.selling_price = sell;
      }
      if (expiryDate && !line.expiry_date) {
        line.expiry_date = expiryDate;
      }
      await line.save({ transaction: t });

      for (const chunk of chunks) {
        const chunkExpiry = chunk.expiry || expiryDate;
        await db.StoreEntry.create(
          {
            receive_date: approvalDate,
            reference_number: referenceNo,
            product_id: sku,
            qty_in: 0,
            qty_out: chunk.qty,
            cost_price: chunk.cost,
            vat_amount: 0,
            selling_price: sell,
            expiry_date: chunkExpiry,
            branch_name: ZONE,
            branchId: transfer.source_branch_id,
            source: "Branch Transfer",
            destination: "Branch Transfer",
            inserted_by: approver || "system",
            facilityId,
            status: "approved",
            type: STORE_ENTRY_TYPE.TRANSFER,
            supplier_code: line.supplier_code || sku,
          },
          { transaction: t }
        );

        await db.StoreEntry.create(
          {
            receive_date: approvalDate,
            reference_number: referenceNo,
            product_id: sku,
            qty_in: chunk.qty,
            qty_out: 0,
            cost_price: chunk.cost,
            vat_amount: 0,
            selling_price: sell,
            expiry_date: chunkExpiry,
            branch_name: ZONE,
            branchId: transfer.destination_branch_id,
            source: "Branch Transfer",
            destination: "Branch Transfer",
            inserted_by: approver || "system",
            facilityId,
            status: "approved",
            type: STORE_ENTRY_TYPE.TRANSFER,
            supplier_code: line.supplier_code || sku,
          },
          { transaction: t }
        );
      }
    }

    transfer.status = "approved";
    transfer.approved_by = approver;
    transfer.approved_by_name = approverName;
    transfer.approved_at = approvedAt;
    await transfer.save({ transaction: t });

    await t.commit();

    void notifyWorkflowPosting({
      facilityId,
      actorUserId: transfer.approved_by || approvedBy,
      documentId: transfer.transfer_no,
      documentType: "Goods transfer",
      eventLabel: "posted",
      extraUserIds: transfer.initiated_by ? [transfer.initiated_by] : [],
      nextStep: {
        moduleTitles: ["Goods", "Transfer History"],
        nextLabel: "Transfer History",
        actionPath: "/app/purchase/inventory?tab=goods-transfer",
        actionVerb: "view",
      },
      details: [
        ["Transfer no", transfer.transfer_no],
        ["Status", "approved"],
        ["Approved by", transfer.approved_by_name || transfer.approved_by],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Goods transfer approved and stock moved",
      data: {
        id: transfer.id,
        transfer_no: transfer.transfer_no,
        status: transfer.status,
        approved_at: transfer.approved_at,
      },
    });
  } catch (error) {
    await t.rollback();
    console.error("approveGoodsTransfer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to approve goods transfer",
      error: error.message,
    });
  }
};

// ---------------------------------------------------------------------------
// REJECT / CANCEL
// ---------------------------------------------------------------------------
exports.rejectGoodsTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { facilityId, rejectedBy, rejection_reason } = req.body;

    if (!id || !facilityId) {
      return res.status(400).json({
        success: false,
        message: "id and facilityId are required",
      });
    }

    const transfer = await db.GoodsTransfer.findOne({
      where: { id, facility_id: facilityId },
    });
    if (!transfer) {
      return res.status(404).json({ success: false, message: "Transfer not found" });
    }
    if (transfer.status !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Cannot reject a transfer in status '${transfer.status}'`,
      });
    }

    transfer.status = "rejected";
    transfer.rejected_by = rejectedBy || req.user?.id || null;
    transfer.rejected_at = moment().format("YYYY-MM-DD HH:mm:ss");
    transfer.rejection_reason = rejection_reason || null;
    await transfer.save();

    return res.status(200).json({
      success: true,
      message: "Goods transfer rejected",
      data: { id: transfer.id, status: transfer.status },
    });
  } catch (error) {
    console.error("rejectGoodsTransfer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject goods transfer",
      error: error.message,
    });
  }
};
