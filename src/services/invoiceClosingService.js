"use strict";

const { Op } = require("sequelize");
const db = require("../models");
const { recordActivity } = require("./activityAuditService");
const { costIncludesInputVat } = require("../constants/taxableStatus");
const inventoryCtrl = require("../controller/inventory");
const { snapPurchaseUnitCost } = require("../utils/purchaseUnitCost");

const VERIFICATION_STATUSES = [
  "awaiting_payment",
  "awaiting_cashier_confirm",
  "awaiting_discount_approval",
  "awaiting_payment_mode_approval",
  "awaiting_payment_method",
  "awaiting_credit_approval",
];

/** @deprecated use VERIFICATION_STATUSES */
const UNPAID_NON_CREDIT_STATUSES = VERIFICATION_STATUSES;

const NON_CREDIT_PAYMENT_TYPES = [
  "cash",
  "transfer",
  "bank",
  "card",
  "split",
  "deposit",
];

const CREDIT_PAYMENT_TYPES = ["credit", "credit_split"];

/**
 * Cost to put back when a sale is reversed.
 * Vatable goods come back at the VAT-inclusive cost, with that VAT kept on the line.
 * Anything else comes back at the full cost, so VAT already removed from the
 * average is not left out of the stock.
 */
async function reversedStockPrice({
  facilityId,
  productId,
  costPrice,
  vatAmount,
  qty,
  transaction,
  valued,
}) {
  const unit = Number(costPrice) || 0;
  const q = Number(qty) || 0;
  const lineVat = Number(vatAmount) || 0;
  if (q <= 0 || unit <= 0) {
    return { cost_price: unit, vat_amount: lineVat };
  }

  const product = await db.Product.findOne({
    where: { sku: productId, facility_id: facilityId },
    attributes: ["taxable", "cost_price"],
    transaction,
  });
  const vatable = costIncludesInputVat(product?.taxable);
  const atPurchasePrice = (gross) =>
    snapPurchaseUnitCost(gross, product?.cost_price);
  const vatPer = lineVat / q;
  const vatInsideUnit = unit - unit / 1.075;
  const vatAlreadyInside = vatPer > 0 && Math.abs(vatPer - vatInsideUnit) < 1;

  if (vatable) {
    let gross = vatAlreadyInside || vatPer <= 0 ? unit : unit + vatPer;
    if (vatPer <= 0) {
      const quote =
        valued ||
        (await inventoryCtrl.getCurrentUnitCost(productId, facilityId, "WAC", {
          transaction,
        }));
      const net = Number(quote?.calculatedCostPrice) || 0;
      const vat = Number(quote?.vatPerUnit) || 0;
      const whole = net > 0 && vat > 0.004 ? Number((net + vat).toFixed(2)) : 0;
      if (whole > gross + 0.004) gross = whole;
    }
    // Keep the VAT inside the cost. A separate vat_amount is taken off again
    // when this return is valued, which is what made reversed stock cheaper.
    return {
      cost_price: Number(gross.toFixed(2)),
      vat_amount: 0,
    };
  }

  if (vatPer > 0 && !vatAlreadyInside) {
    return {
      cost_price: Number((unit + vatPer).toFixed(2)),
      vat_amount: 0,
    };
  }

  const quote =
    valued ||
    (await inventoryCtrl.getCurrentUnitCost(productId, facilityId, "WAC", {
      transaction,
    }));
  const net = Number(quote?.calculatedCostPrice) || 0;
  const vat = Number(quote?.vatPerUnit) || 0;
  if (net > 0 && vat > 0.004) {
    const whole = Number((net + vat).toFixed(2));
    if (whole > unit + 0.004) {
      return { cost_price: atPurchasePrice(whole), vat_amount: 0 };
    }
  }
  return { cost_price: atPurchasePrice(unit), vat_amount: 0 };
}

function normalizeHistory(history) {
  if (Array.isArray(history)) return history;
  if (typeof history === "string" && history.trim()) {
    try {
      const parsed = JSON.parse(history);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function pushHistory(history, status, userId, note) {
  const list = [...normalizeHistory(history)];
  list.push({
    status,
    at: new Date().toISOString(),
    by: userId || "system",
    note: note || null,
  });
  return list;
}

function collectedAmountFromHistory(history) {
  const list = normalizeHistory(history);
  let total = 0;
  for (const h of list) {
    total += Number(h?.collection?.amount) || 0;
    total += Number(h?.deposit_application?.amount) || 0;
  }
  return Number(total.toFixed(2));
}

async function saleHasAnyPayment({
  facilityId,
  saleCode,
  workflow,
  transaction = null,
} = {}) {
  const fromHistory = collectedAmountFromHistory(workflow?.history);
  if (fromHistory > 0.05) {
    return { paid: true, amount: fromHistory, source: "history" };
  }

  if (db.CustomerEntry) {
    const rows = await db.CustomerEntry.findAll({
      where: {
        facilityId,
        [Op.or]: [{ receiptNo: saleCode }, { link_id: saleCode }],
        type: "deposit",
      },
      attributes: ["cost", "type"],
      transaction,
    });
    const paid = rows.reduce(
      (sum, r) => sum + (parseFloat(r.cost || 0) || 0),
      0,
    );
    if (paid > 0.05) {
      return {
        paid: true,
        amount: Number(paid.toFixed(2)),
        source: "customer_entries",
      };
    }
  }

  return { paid: false, amount: 0 };
}

/**
 * Reverse (void) a single unpaid non-credit sale invoice:
 * removes GL / store / customer entries + invoice, cancels sale workflow.
 */
async function voidUnpaidNonCreditSale({
  facilityId,
  saleCode,
  userId = "system",
  reason = "Auto-reversed after daily closing time (still on Verification Points, unpaid)",
  transaction: outerTx = null,
} = {}) {
  const ownTx = !outerTx;
  const transaction = outerTx || (await db.sequelize.transaction());

  try {
    const normalizedRef = String(saleCode || "").trim();
    if (!facilityId || !normalizedRef) {
      throw Object.assign(new Error("facilityId and saleCode are required"), {
        status: 400,
      });
    }

    const workflow = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: normalizedRef },
      transaction,
    });

    if (workflow) {
      const st = String(workflow.status || "").toLowerCase();
      if (st === "cancelled" || st === "reversed") {
        if (ownTx) await transaction.commit();
        return { skipped: true, sale_code: normalizedRef, reason: "already_cancelled" };
      }
      if (!VERIFICATION_STATUSES.includes(st)) {
        throw Object.assign(
          new Error(
            `Sale ${normalizedRef} is not on Verification Points (${st})`,
          ),
          { status: 400 },
        );
      }
      const payCheck = await saleHasAnyPayment({
        facilityId,
        saleCode: normalizedRef,
        workflow,
        transaction,
      });
      if (payCheck.paid) {
        if (ownTx) await transaction.commit();
        return {
          skipped: true,
          sale_code: normalizedRef,
          reason: "has_payment",
          amount_paid: payCheck.amount,
        };
      }
    }

    const invoice = await db.Invoice.findOne({
      where: {
        facility_id: facilityId,
        invoice_ref: normalizedRef,
        type: "sales",
      },
      transaction,
    });

    // Soft void: reverse GL with compensating lines (keep audit trail)
    const ledgerRows = await db.GeneralLedger.findAll({
      where: {
        facility_id: facilityId,
        reference_number: normalizedRef,
      },
      transaction,
    });
    let reversedLedgerCount = 0;
    for (const row of ledgerRows) {
      const plain = row.get ? row.get({ plain: true }) : row;
      const desc = String(plain.transaction_description || "");
      if (/^VOID:/i.test(desc)) continue;
      const dr = parseFloat(plain.dr || plain.debit || 0);
      const cr = parseFloat(plain.cr || plain.credit || 0);
      if (dr === 0 && cr === 0) continue;
      const clone = { ...plain };
      delete clone.transaction_id;
      delete clone.id;
      delete clone.createdAt;
      delete clone.updatedAt;
      delete clone.created_at;
      delete clone.updated_at;
      clone.dr = cr;
      clone.cr = dr;
      clone.status = "reversed";
      clone.transaction_description = `VOID: ${plain.transaction_description || normalizedRef}`.slice(
        0,
        500,
      );
      clone.purpose_of_payment =
        plain.purpose_of_payment || "Void unpaid invoice";
      // Keep original party ref so customer A/R and deposit nets reverse correctly.
      // VOID marker stays in the description / purpose only.
      clone.transaction_ref = plain.transaction_ref;
      await db.GeneralLedger.create(clone, { transaction });
      reversedLedgerCount += 1;
    }

    // Soft reverse stock movements (qty_out → compensating qty_in)
    const storeRows = await db.StoreEntry.findAll({
      where: {
        facilityId,
        reference_number: normalizedRef,
      },
      transaction,
    });
    let reversedStoreEntries = 0;
    const valuedBySku = new Map();
    for (const row of storeRows) {
      const plain = row.get ? row.get({ plain: true }) : row;
      if (String(plain.status || "").toLowerCase() === "voided") continue;
      if (String(plain.destination || "").toLowerCase() === "void") continue;
      const qtyOut = parseFloat(plain.qty_out || 0);
      const qtyIn = parseFloat(plain.qty_in || 0);
      if (qtyOut <= 0 && qtyIn <= 0) continue;
      const clone = { ...plain };
      delete clone.id;
      delete clone.entry_id;
      delete clone.createdAt;
      delete clone.updatedAt;
      delete clone.created_at;
      delete clone.updated_at;
      clone.qty_in = qtyOut;
      clone.qty_out = qtyIn;
      clone.type = plain.type || "sales";
      clone.status = "voided";
      clone.destination = "void";
      clone.reference_number = normalizedRef;
      if (qtyOut > 0 && plain.product_id) {
        const sku = String(plain.product_id);
        if (!valuedBySku.has(sku)) {
          valuedBySku.set(
            sku,
            await inventoryCtrl.getCurrentUnitCost(sku, facilityId, "WAC", {
              transaction,
            }),
          );
        }
        const priced = await reversedStockPrice({
          facilityId,
          productId: sku,
          costPrice: plain.cost_price,
          vatAmount: plain.vat_amount,
          qty: qtyOut,
          transaction,
          valued: valuedBySku.get(sku),
        });
        clone.cost_price = priced.cost_price;
        clone.vat_amount = priced.vat_amount;
      }
      await db.StoreEntry.create(clone, { transaction });
      reversedStoreEntries += 1;
    }

    const deletedCustomerEntries = await db.CustomerEntry.destroy({
      where: {
        facilityId,
        [Op.or]: [{ receiptNo: normalizedRef }, { link_id: normalizedRef }],
      },
      transaction,
    });

    if (invoice) {
      const nextDesc = [invoice.description, reason].filter(Boolean).join(" | ");
      await invoice.update({ description: nextDesc }, { transaction });
    }

    // Soft-cancel: leave fulfillment rows for audit (no hard-delete)

    const deletedLedgerCount = reversedLedgerCount;
    const deletedStoreEntries = reversedStoreEntries;

    const prevStatus = workflow?.status || null;
    const prevPaymentType = workflow?.payment_type || null;
    const prevAmount = workflow?.amount || invoice?.amount || null;

    if (workflow) {
      const nextNotes = [workflow.notes, reason].filter(Boolean).join(" | ");
      const nextHistory = pushHistory(
        workflow.history,
        "cancelled",
        userId,
        reason,
      );
      await db.SaleWorkflow.update(
        {
          status: "cancelled",
          hold_overnight: true,
          notes: nextNotes,
          history: nextHistory,
          updated_by: userId,
        },
        {
          where: {
            facility_id: facilityId,
            sale_code: normalizedRef,
          },
          transaction,
        },
      );
    }

    if (ownTx) await transaction.commit();

    await recordActivity({
      facilityId,
      userId,
      action: "delete",
      entityType: "sales_invoice",
      entityId: normalizedRef,
      entityLabel: normalizedRef,
      before: {
        payment_type: prevPaymentType,
        status: prevStatus,
        amount: prevAmount,
      },
      after: { status: "cancelled" },
      remark: reason,
      meta: {
        deleted_ledger_entries: deletedLedgerCount || 0,
        deleted_store_entries: deletedStoreEntries || 0,
        deleted_customer_entries: deletedCustomerEntries || 0,
        auto_close: true,
      },
    });

    return {
      success: true,
      sale_code: normalizedRef,
      deleted_ledger_entries: deletedLedgerCount || 0,
      deleted_store_entries: deletedStoreEntries || 0,
      deleted_customer_entries: deletedCustomerEntries || 0,
      workflow_cancelled: Boolean(workflow),
      invoice_deleted: Boolean(invoice),
    };
  } catch (err) {
    if (ownTx) await transaction.rollback().catch(() => {});
    throw err;
  }
}

/**
 * Reverse invoices still on Verification Points with no payment collected.
 * Unapproved credit is included. Partially paid invoices are kept.
 */
async function reverseUnpaidNonCreditInvoicesForFacility({
  facilityId,
  userId = "system",
  reason = "Auto-reversed after daily closing time (still on Verification Points, unpaid)",
} = {}) {
  const rows = await db.SaleWorkflow.findAll({
    where: {
      facility_id: facilityId,
      status: { [Op.in]: VERIFICATION_STATUSES },
    },
    order: [["created_at", "ASC"]],
  });

  const results = [];
  for (const row of rows) {
    const payCheck = await saleHasAnyPayment({
      facilityId,
      saleCode: row.sale_code,
      workflow: row,
    });
    if (payCheck.paid) {
      results.push({
        sale_code: row.sale_code,
        skipped: true,
        reason: "has_payment",
        amount_paid: payCheck.amount,
      });
      continue;
    }
    try {
      const out = await voidUnpaidNonCreditSale({
        facilityId,
        saleCode: row.sale_code,
        userId,
        reason,
      });
      results.push({ sale_code: row.sale_code, ...out });
    } catch (err) {
      results.push({
        sale_code: row.sale_code,
        success: false,
        error: err.message,
      });
    }
  }

  return {
    facilityId,
    candidates: rows.length,
    reversed: results.filter((r) => r.success).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => r.success === false).length,
    results,
  };
}

function parseClosingTime(hhmm) {
  const m = String(hhmm || "17:00").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: 17, minute: 0 };
  const hour = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const minute = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return { hour, minute };
}

/** Normalize DATEONLY / Date / ISO strings to YYYY-MM-DD without server TZ shift. */
function toDateOnly(value) {
  if (value == null || value === "") return null;
  const iso = value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString()
    : String(value);
  const m = iso.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/** Current HH:mm and YYYY-MM-DD in a timezone (fallback: Africa/Lagos). */
function getNowPartsInTimezone(timeZone = "Africa/Lagos", now = new Date()) {
  const tz = timeZone || "Africa/Lagos";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      hour12: false,
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    let hour = parseInt(get("hour"), 10);
    if (!Number.isFinite(hour) || hour === 24) hour = 0;
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      hour,
      minute: parseInt(get("minute"), 10) || 0,
      timeZone: tz,
    };
  } catch (_) {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return {
      date: `${y}-${m}-${d}`,
      hour: now.getHours(),
      minute: now.getMinutes(),
      timeZone: "local",
    };
  }
}

function isPastClosingTime(business, now = new Date()) {
  if (!business?.invoice_closing_enabled) return false;
  const { hour: closeH, minute: closeM } = parseClosingTime(
    business.invoice_closing_time,
  );
  const parts = getNowPartsInTimezone(
    business.invoice_closing_timezone || "Africa/Lagos",
    now,
  );
  const nowMins = parts.hour * 60 + parts.minute;
  const closeMins = closeH * 60 + closeM;
  return nowMins >= closeMins;
}

module.exports = {
  voidUnpaidNonCreditSale,
  reverseUnpaidNonCreditInvoicesForFacility,
  isPastClosingTime,
  getNowPartsInTimezone,
  parseClosingTime,
  toDateOnly,
  collectedAmountFromHistory,
  saleHasAnyPayment,
  VERIFICATION_STATUSES,
  UNPAID_NON_CREDIT_STATUSES,
  NON_CREDIT_PAYMENT_TYPES,
  CREDIT_PAYMENT_TYPES,
};
