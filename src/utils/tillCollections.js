const db = require("../models");

function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Buffer.isBuffer(raw)) return raw;
  try {
    return JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
  } catch {
    return {};
  }
}

/** cash | card | transfer | null */
function classifyCollectionMode(mode) {
  const m = String(mode || "")
    .toLowerCase()
    .trim();
  if (m === "cash") return "cash";
  if (m === "card") return "card";
  if (
    m === "bank" ||
    m === "transfer" ||
    m === "bank transfer" ||
    m === "cheque"
  ) {
    return "transfer";
  }
  return null;
}

function classifyTillExpense(mode, paymentMeta) {
  const meta = parseMeta(paymentMeta);
  const tagged = String(meta.till_mode || "").toLowerCase().trim();
  if (tagged === "cash" || tagged === "card" || tagged === "transfer") {
    return tagged;
  }
  const fromMode = classifyCollectionMode(mode);
  if (fromMode) return fromMode;
  if (String(mode || "").toLowerCase() === "bank") return "transfer";
  return null;
}

/**
 * Sum imprest/direct expenses by till mode for a date range.
 * Optional cashierUserId limits to that user's till.
 */
async function loadTillExpenses({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const empty = { cash: 0, card: 0, transfer: 0, lines: [] };
  if (!facilityId) return empty;
  try {
    const where = ["facility_id = :facilityId", "transaction_date BETWEEN :fromDate AND :toDate"];
    const replacements = { facilityId, fromDate, toDate };
    if (cashierUserId) {
      where.push("user_id = :cashierUserId");
      replacements.cashierUserId = String(cashierUserId);
    }
    const rows = await db.sequelize.query(
      `SELECT id, user_id, reference_display, ref_number, remark,
              mode_of_payment, payment_meta_json, total_payment, transaction_date
       FROM impress
       WHERE ${where.join(" AND ")}`,
      {
        replacements,
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );
    const totals = { cash: 0, card: 0, transfer: 0 };
    const lines = [];
    for (const row of rows || []) {
      const side = classifyTillExpense(row.mode_of_payment, row.payment_meta_json);
      if (!side) continue;
      const amount = money(row.total_payment);
      totals[side] += amount;
      lines.push({
        id: row.id,
        user_id: row.user_id,
        sale_code: row.reference_display || row.ref_number,
        description: row.remark,
        payment_type: `expense (${side})`,
        till_mode: side,
        amount,
        transaction_date: row.transaction_date,
      });
    }
    return {
      cash: money(totals.cash),
      card: money(totals.card),
      transfer: money(totals.transfer),
      lines,
    };
  } catch (err) {
    console.warn("loadTillExpenses:", err.message);
    return empty;
  }
}

/**
 * Sum supplier Pay Bill payments by till mode for a date range.
 * Optional cashierUserId limits to that user's payments.
 */
async function loadTillPayBills({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const empty = { cash: 0, card: 0, transfer: 0, lines: [] };
  if (!facilityId) return empty;
  try {
    const where = [
      "facilityId = :facilityId",
      "type = 'payment'",
      "cost > 0",
      `(
         (transaction_date IS NOT NULL
           AND transaction_date >= :fromDate
           AND transaction_date < DATE_ADD(:toDate, INTERVAL 1 DAY))
         OR (transaction_date IS NULL
           AND created_at >= :fromDate
           AND created_at < DATE_ADD(:toDate, INTERVAL 1 DAY))
       )`,
    ];
    const replacements = { facilityId, fromDate, toDate };
    if (cashierUserId) {
      where.push(
        "created_by = :cashierUserId",
      );
      replacements.cashierUserId = String(cashierUserId);
    }
    const rows = await db.sequelize.query(
      `SELECT entry_id, created_by AS user_id, receiptNo, description,
              mode_of_payment, cost, transaction_date, created_at, supplier_number
       FROM supplier_entries
       WHERE ${where.join(" AND ")}`,
      {
        replacements,
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );
    const totals = { cash: 0, card: 0, transfer: 0 };
    const lines = [];
    for (const row of rows || []) {
      const side = classifyCollectionMode(row.mode_of_payment);
      if (!side) continue;
      const amount = money(row.cost);
      totals[side] += amount;
      lines.push({
        id: row.entry_id,
        user_id: row.user_id,
        sale_code: row.receiptNo,
        party: row.supplier_number || "",
        description: row.description,
        payment_type: `pay bill (${side})`,
        till_mode: side,
        amount,
        transaction_date: row.transaction_date || row.created_at,
      });
    }
    return {
      cash: money(totals.cash),
      card: money(totals.card),
      transfer: money(totals.transfer),
      lines,
    };
  } catch (err) {
    console.warn("loadTillPayBills:", err.message);
    return empty;
  }
}

function emptyTillBucket() {
  return { cash: 0, card: 0, transfer: 0, lines: [] };
}

/** Till left after collections, spend, and a confirmed hand-in. */
function retireAfterHandIn(collected, spent, handed) {
  return money(Math.max(0, money(collected) - money(spent) - money(handed)));
}

/**
 * Amounts already confirmed on Collection Reconciliation for the date range.
 * Uses the greater of expected and received so a shortage still clears the till.
 */
async function loadHandedToSafe({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const empty = { cash: 0, card: 0, transfer: 0 };
  if (!facilityId || !fromDate || !toDate) return empty;
  const where = [
    "facility_id = :facilityId",
    "recon_date BETWEEN :fromDate AND :toDate",
    "status IN ('confirmed', 'variance')",
  ];
  const replacements = {
    facilityId: String(facilityId),
    fromDate,
    toDate,
  };
  if (cashierUserId) {
    where.push("cashier_user_id = :cashierUserId");
    replacements.cashierUserId = String(cashierUserId);
  }
  const sql = `SELECT
         COALESCE(SUM(GREATEST(IFNULL(expected_cash, 0), IFNULL(received_cash, 0))), 0) AS cash,
         COALESCE(SUM(GREATEST(IFNULL(expected_card, 0), IFNULL(received_card, 0))), 0) AS card,
         COALESCE(SUM(GREATEST(IFNULL(expected_transfer, 0), IFNULL(received_transfer, 0))), 0) AS transfer
       FROM collection_reconciliations
       WHERE ${where.join(" AND ")}`;
  try {
    const rows = await db.sequelize.query(sql, {
      replacements,
      type: db.Sequelize.QueryTypes.SELECT,
    });
    const row = rows?.[0] || {};
    return {
      cash: money(row.cash),
      card: money(row.card),
      transfer: money(row.transfer),
    };
  } catch (err) {
    console.warn("loadHandedToSafe:", err.message);
    return empty;
  }
}

/**
 * Cash moved out of the till to bank (or another account) via cash_transfers.
 * Counts against cash-to-retire for the cashier.
 * Collection Reconciliation hand-ins (cash_to_safe / cash_shortage) are excluded:
 * those are already cleared on the cashier who was confirmed, and created_by is
 * the person who clicked confirm, not that cashier.
 */
async function loadTillCashTransfersOut({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const empty = { cash: 0, lines: [] };
  if (!facilityId || !fromDate || !toDate) return empty;
  try {
    let tillCashCodes = [];
    try {
      const biz = await db.sequelize.query(
        `SELECT recon_cash_account_code
           FROM business
          WHERE id = :facilityId
          LIMIT 1`,
        {
          replacements: { facilityId: String(facilityId) },
          type: db.Sequelize.QueryTypes.SELECT,
        },
      );
      const code = String(biz?.[0]?.recon_cash_account_code || "").trim();
      if (code) tillCashCodes.push(code);
    } catch (_) {
      // column may be missing on older DBs
    }

    try {
      const cashHeads = await db.sequelize.query(
        `SELECT code
           FROM account_category
          WHERE facility_id = :facilityId
            AND (
              LOWER(IFNULL(description, '')) LIKE '%cash on hand%'
              OR LOWER(IFNULL(description, '')) LIKE '%till%'
              OR LOWER(IFNULL(category, '')) LIKE '%cash%'
              OR code IN ('112199', '112200')
            )`,
        {
          replacements: { facilityId: String(facilityId) },
          type: db.Sequelize.QueryTypes.SELECT,
        },
      );
      for (const row of cashHeads || []) {
        const c = String(row.code || "").trim();
        if (c && !tillCashCodes.includes(c)) tillCashCodes.push(c);
      }
    } catch (_) {
      // ignore
    }

    const where = [
      "facilityId = :facilityId",
      "`date` BETWEEN :fromDate AND :toDate",
      "amount > 0",
      "(status IS NULL OR LOWER(status) IN ('completed', 'posted', 'paid', ''))",
      "LOWER(IFNULL(transaction_type, '')) NOT IN ('cash_to_safe', 'cash_shortage')",
      "LOWER(IFNULL(remarks, '')) NOT LIKE 'collection reconciliation%'",
    ];
    const replacements = {
      facilityId: String(facilityId),
      fromDate,
      toDate,
    };
    if (cashierUserId) {
      where.push("created_by = :cashierUserId");
      replacements.cashierUserId = String(cashierUserId);
    }

    const fromFilterParts = [
      "LOWER(IFNULL(remarks, '')) LIKE 'till:%'",
      "LOWER(IFNULL(remarks, '')) LIKE 'till cash out%'",
      "LOWER(IFNULL(remarks, '')) LIKE '%cash exchange%'",
    ];
    if (tillCashCodes.length) {
      const placeholders = tillCashCodes.map((_, i) => `:tillCash${i}`);
      tillCashCodes.forEach((c, i) => {
        replacements[`tillCash${i}`] = c;
      });
      fromFilterParts.push(`from_account IN (${placeholders.join(", ")})`);
    }
    where.push(`(${fromFilterParts.join(" OR ")})`);

    const rows = await db.sequelize.query(
      `SELECT transfer_id, from_account, to_account, amount, remarks,
              created_by AS user_id, \`date\` AS transaction_date, reference_number
         FROM cash_transfers
        WHERE ${where.join(" AND ")}
        ORDER BY \`date\` DESC, created_at DESC`,
      {
        replacements,
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );

    let total = 0;
    const lines = [];
    for (const row of rows || []) {
      const amount = money(row.amount);
      total += amount;
      lines.push({
        id: row.transfer_id,
        user_id: row.user_id,
        sale_code: row.reference_number || row.transfer_id,
        description:
          row.remarks ||
          `Cash transfer ${row.from_account} → ${row.to_account}`,
        payment_type: "cash transfer out",
        till_mode: "cash",
        amount,
        transaction_date: row.transaction_date,
        from_account: row.from_account,
        to_account: row.to_account,
      });
    }
    return { cash: money(total), lines };
  } catch (err) {
    console.warn("loadTillCashTransfersOut:", err.message);
    return empty;
  }
}

/**
 * Imprest + Pay Bill spend for a till, optionally limited to one cashier.
 * Cash till also subtracts inter-bank / cash-to-bank transfers out.
 */
async function loadTillSpend({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const [imprest, payBills, cashTransfers] = await Promise.all([
    loadTillExpenses({
      facilityId,
      fromDate,
      toDate,
      cashierUserId,
    }),
    loadTillPayBills({
      facilityId,
      fromDate,
      toDate,
      cashierUserId,
    }),
    loadTillCashTransfersOut({
      facilityId,
      fromDate,
      toDate,
      cashierUserId,
    }),
  ]);
  return {
    imprest,
    payBills,
    cashTransfers,
    cash: money(
      (imprest.cash || 0) +
        (payBills.cash || 0) +
        (cashTransfers.cash || 0),
    ),
    card: money((imprest.card || 0) + (payBills.card || 0)),
    transfer: money((imprest.transfer || 0) + (payBills.transfer || 0)),
    lines: [
      ...(imprest.lines || []),
      ...(payBills.lines || []),
      ...(cashTransfers.lines || []),
    ],
  };
}

module.exports = {
  money,
  classifyCollectionMode,
  classifyTillExpense,
  loadTillExpenses,
  loadTillPayBills,
  loadTillCashTransfersOut,
  loadTillSpend,
  loadHandedToSafe,
  retireAfterHandIn,
  emptyTillBucket,
};
