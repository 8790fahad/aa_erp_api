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

/**
 * POS channel accounts are card even when the receipt was saved as bank transfer.
 * posAccountIds is a Set of bank_accounts.id values.
 */
function classifyCollectionEntry(mode, bankAccountId, posAccountIds) {
  const bankId = String(bankAccountId == null ? "" : bankAccountId).trim();
  if (bankId && posAccountIds && posAccountIds.has(bankId)) return "card";
  return classifyCollectionMode(mode);
}

function invoiceRefsFromText(text) {
  const found = String(text || "").match(/INV-\d+/gi) || [];
  return [...new Set(found.map((value) => value.toUpperCase()))];
}

const classificationCache = new Map();

function readClassificationCache(key) {
  const hit = classificationCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > 2500) {
    classificationCache.delete(key);
    return null;
  }
  return hit.value;
}

function writeClassificationCache(key, value) {
  classificationCache.set(key, { at: Date.now(), value });
  return value;
}

async function loadPosTillAccounts(facilityId) {
  const empty = { ids: new Set(), heads: new Set() };
  if (!facilityId) return empty;
  const cacheKey = `pos:${facilityId}`;
  const cached = readClassificationCache(cacheKey);
  if (cached) return cached;
  try {
    const rows = await db.sequelize.query(
      `SELECT id, head
         FROM bank_accounts
        WHERE facility_id = :facilityId
          AND LOWER(IFNULL(channel, '')) = 'pos'`,
      {
        replacements: { facilityId: String(facilityId) },
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );
    const ids = new Set();
    const heads = new Set();
    for (const row of rows || []) {
      const id = String(row.id == null ? "" : row.id).trim();
      const head = String(row.head || "").trim();
      if (id) ids.add(id);
      if (head) heads.add(head);
    }
    return writeClassificationCache(cacheKey, { ids, heads });
  } catch (err) {
    console.warn("loadPosTillAccounts:", err.message);
    return empty;
  }
}

async function loadTillCashAccountCodes(facilityId) {
  const codes = new Set(["112199"]);
  if (!facilityId) return codes;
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
    if (code) codes.add(code);
  } catch (_) {
    // column may be missing on older DBs
  }
  try {
    const cashHeads = await db.sequelize.query(
      `SELECT code, description
         FROM account_category
        WHERE facility_id = :facilityId
          AND (
            LOWER(IFNULL(description, '')) LIKE '%cash on hand%'
            OR code IN ('112199', '112200')
          )`,
      {
        replacements: { facilityId: String(facilityId) },
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );
    for (const row of cashHeads || []) {
      const code = String(row.code || "").trim();
      const description = String(row.description || "").toLowerCase();
      if (!code) continue;
      if (description.includes("holding") || description.includes("safe")) continue;
      codes.add(code);
    }
  } catch (_) {
    // ignore
  }
  return codes;
}

/**
 * Approved journals that credit till cash and debit a POS account, matched to
 * the original cash collection by invoice. The cash line date can differ from
 * the collection date, so the adjustment follows the collection.
 * Returns Map<entry_id, amount moved from cash to card>.
 */
async function loadCashToPosReclass({
  facilityId,
  fromDate,
  toDate,
  branchId = 0,
}) {
  const reclass = new Map();
  if (!facilityId || !fromDate || !toDate) return reclass;
  const bid = Number(branchId) > 0 ? Number(branchId) : 0;
  const cacheKey = `reclass:${facilityId}:${fromDate}:${toDate}:${bid}`;
  const cached = readClassificationCache(cacheKey);
  if (cached) return cached;

  try {
    const [posAccounts, cashCodes] = await Promise.all([
      loadPosTillAccounts(facilityId),
      loadTillCashAccountCodes(facilityId),
    ]);
    if (!posAccounts.heads.size || !cashCodes.size) {
      return writeClassificationCache(cacheKey, reclass);
    }

    const journalRows = await db.sequelize.query(
      `SELECT
         d.transaction_ref,
         d.reference_number,
         d.description,
         d.notes,
         l.account_code,
         l.debit,
         l.credit,
         l.line_description
       FROM aa_journal_drafts d
       INNER JOIN aa_journal_draft_lines l
         ON l.transaction_ref = d.transaction_ref
        AND l.facility_id = d.facility_id
       WHERE d.facility_id = :facilityId
         AND LOWER(IFNULL(d.status, '')) = 'approved'`,
      {
        replacements: { facilityId: String(facilityId) },
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );

    const journals = new Map();
    for (const row of journalRows || []) {
      const ref = String(row.transaction_ref || "").trim();
      if (!ref) continue;
      if (!journals.has(ref)) {
        journals.set(ref, {
          reference_number: row.reference_number,
          description: row.description,
          notes: row.notes,
          cashCredit: 0,
          posDebit: 0,
          invoices: new Set(),
        });
      }
      const journal = journals.get(ref);
      const account = String(row.account_code || "").trim();
      if (cashCodes.has(account)) journal.cashCredit += money(row.credit);
      if (posAccounts.heads.has(account)) journal.posDebit += money(row.debit);
      for (const inv of invoiceRefsFromText(
        `${row.description || ""} ${row.notes || ""} ${row.line_description || ""}`,
      )) {
        journal.invoices.add(inv);
      }
    }

    const corrections = [];
    for (const journal of journals.values()) {
      const amount = money(Math.min(journal.cashCredit, journal.posDebit));
      if (amount <= 0 || !journal.invoices.size) continue;
      corrections.push({
        amount,
        invoices: [...journal.invoices],
        reference_number: journal.reference_number,
      });
    }
    if (!corrections.length) return writeClassificationCache(cacheKey, reclass);

    const depositRows = await db.sequelize.query(
      `SELECT
         ce.entry_id,
         ce.created_by,
         ce.cost,
         ce.mode_of_payment,
         ce.bank_account_id,
         ce.receiptNo,
         ce.link_id,
         ce.created_at
       FROM customer_entries ce
       WHERE ce.facilityId = :facilityId
         AND ce.type = 'deposit'
         AND ce.cost > 0
         AND ce.created_at >= :fromDate
         AND ce.created_at < DATE_ADD(:toDate, INTERVAL 1 DAY)
         AND (:branchId = 0 OR ce.branch_id = :branchId)
         AND ${COLLECTION_ENTRY_FILTER.replace(/\n/g, " ")}
       ORDER BY ce.created_at ASC, ce.entry_id ASC`,
      {
        replacements: {
          facilityId: String(facilityId),
          fromDate,
          toDate,
          branchId: bid,
        },
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );

    const cashDeposits = [];
    for (const row of depositRows || []) {
      const side = classifyCollectionEntry(
        row.mode_of_payment,
        row.bank_account_id,
        posAccounts.ids,
      );
      if (side !== "cash") continue;
      const invoices = new Set([
        ...invoiceRefsFromText(row.link_id),
        ...invoiceRefsFromText(row.receiptNo),
      ]);
      if (!invoices.size) continue;
      cashDeposits.push({
        entry_id: String(row.entry_id),
        cashier_user_id: String(row.created_by || "").trim(),
        amount: money(row.cost),
        remaining: money(row.cost),
        invoices,
      });
    }

    for (const correction of corrections) {
      let left = correction.amount;
      const candidates = cashDeposits.filter((deposit) =>
        correction.invoices.some((inv) => deposit.invoices.has(inv)),
      );
      const exact = candidates.filter(
        (deposit) =>
          deposit.remaining > 0 && Math.abs(deposit.remaining - left) < 0.009,
      );
      const ordered = exact.length === 1 ? exact : candidates;
      for (const deposit of ordered) {
        if (left <= 0) break;
        if (deposit.remaining <= 0) continue;
        const take = money(Math.min(deposit.remaining, left));
        if (take <= 0) continue;
        deposit.remaining = money(deposit.remaining - take);
        left = money(left - take);
        reclass.set(
          deposit.entry_id,
          money((reclass.get(deposit.entry_id) || 0) + take),
        );
      }
    }
    return writeClassificationCache(cacheKey, reclass);
  } catch (err) {
    console.warn("loadCashToPosReclass:", err.message);
    return reclass;
  }
}

/** Split one collection into cash / card / transfer after POS and journal rules. */
function collectionSideAmounts(row, posAccountIds, reclassMap) {
  const amount = money(row?.cost ?? row?.amount);
  const side = classifyCollectionEntry(
    row?.mode_of_payment,
    row?.bank_account_id,
    posAccountIds,
  );
  const entryId = String(row?.entry_id == null ? "" : row.entry_id);
  const moved =
    side === "cash" ? money(reclassMap?.get(entryId) || 0) : 0;
  const cashMoved = money(Math.min(amount, moved));
  return {
    side,
    cash: side === "cash" ? money(amount - cashMoved) : 0,
    card: side === "card" ? amount : cashMoved,
    transfer: side === "transfer" ? amount : 0,
    reclassed: cashMoved,
  };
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

const USER_TILL_TRANSFER_TYPE = "user_till_transfer";

let cashTransferUserColumnsReady = false;
async function ensureCashTransferUserColumns() {
  if (cashTransferUserColumnsReady) return;
  try {
    const cols = await db.sequelize.query(
      `SELECT COLUMN_NAME AS name
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'cash_transfers'
          AND COLUMN_NAME IN ('from_user_id', 'to_user_id')`,
      { type: db.Sequelize.QueryTypes.SELECT },
    );
    const have = new Set(
      (cols || []).map((c) => String(c.name || c.COLUMN_NAME || "")),
    );
    const adds = [];
    if (!have.has("from_user_id")) {
      adds.push("ADD COLUMN from_user_id VARCHAR(100) NULL");
    }
    if (!have.has("to_user_id")) {
      adds.push("ADD COLUMN to_user_id VARCHAR(100) NULL");
    }
    if (adds.length) {
      await db.sequelize.query(
        `ALTER TABLE cash_transfers ${adds.join(", ")}`,
      );
    }
    cashTransferUserColumnsReady = true;
  } catch (err) {
    console.warn("ensureCashTransferUserColumns:", err.message);
  }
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
  await ensureCashTransferUserColumns();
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
      "LOWER(IFNULL(transaction_type, '')) NOT IN ('cash_to_safe', 'cash_shortage', 'user_till_transfer')",
      "LOWER(IFNULL(remarks, '')) NOT LIKE 'collection reconciliation%'",
      "(from_user_id IS NULL OR from_user_id = '')",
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
 * User-to-user till custody. Keyed by from_user_id / to_user_id, not created_by.
 * Does not post GL. Out reduces sender cash to retire; in increases receiver.
 */
async function loadTillUserTransfers({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const empty = {
    in: { cash: 0, lines: [] },
    out: { cash: 0, lines: [] },
  };
  if (!facilityId || !fromDate || !toDate) return empty;
  await ensureCashTransferUserColumns();
  try {
    const where = [
      "facilityId = :facilityId",
      "`date` BETWEEN :fromDate AND :toDate",
      "amount > 0",
      "(status IS NULL OR LOWER(status) IN ('completed', 'posted', 'paid', ''))",
      "LOWER(IFNULL(transaction_type, '')) = :userTillType",
      "from_user_id IS NOT NULL",
      "from_user_id <> ''",
      "to_user_id IS NOT NULL",
      "to_user_id <> ''",
    ];
    const replacements = {
      facilityId: String(facilityId),
      fromDate,
      toDate,
      userTillType: USER_TILL_TRANSFER_TYPE,
    };
    if (cashierUserId) {
      where.push("(from_user_id = :cashierUserId OR to_user_id = :cashierUserId)");
      replacements.cashierUserId = String(cashierUserId);
    }
    const rows = await db.sequelize.query(
      `SELECT transfer_id, amount, remarks, created_by, from_user_id, to_user_id,
              \`date\` AS transaction_date, created_at, reference_number
         FROM cash_transfers
        WHERE ${where.join(" AND ")}
        ORDER BY \`date\` DESC, created_at DESC`,
      {
        replacements,
        type: db.Sequelize.QueryTypes.SELECT,
      },
    );

    const incoming = { cash: 0, lines: [] };
    const outgoing = { cash: 0, lines: [] };
    const cashier = cashierUserId ? String(cashierUserId) : "";
    for (const row of rows || []) {
      const amount = money(row.amount);
      const fromId = String(row.from_user_id || "").trim();
      const toId = String(row.to_user_id || "").trim();
      const base = {
        id: row.transfer_id,
        sale_code: row.reference_number || row.transfer_id,
        description: row.remarks || `User till transfer ${fromId} → ${toId}`,
        till_mode: "cash",
        amount,
        transaction_date: row.created_at || row.transaction_date,
        from_user_id: fromId,
        to_user_id: toId,
        created_by: row.created_by,
      };
      if (!cashier || fromId === cashier) {
        outgoing.cash += amount;
        outgoing.lines.push({
          ...base,
          user_id: fromId,
          payment_type: "user till transfer out",
        });
      }
      if (!cashier || toId === cashier) {
        incoming.cash += amount;
        incoming.lines.push({
          ...base,
          user_id: toId,
          payment_type: "user till transfer in",
        });
      }
    }
    return {
      in: { cash: money(incoming.cash), lines: incoming.lines },
      out: { cash: money(outgoing.cash), lines: outgoing.lines },
    };
  } catch (err) {
    console.warn("loadTillUserTransfers:", err.message);
    return empty;
  }
}

const COLLECTION_ENTRY_FILTER = `
  (
    ce.description LIKE 'Sale payment%'
    OR ce.link_id LIKE 'INV-%'
    OR ce.receiptNo LIKE 'INV-%'
    OR ce.receiptNo LIKE 'AD-%'
    OR ce.description LIKE '%advance%'
    OR ce.description LIKE '%Advance%'
    OR ce.description LIKE '%Collection Points advance%'
    OR ce.description LIKE '%Verification Points advance%'
  )
`;

async function loadUserCollectedCash({
  facilityId,
  fromDate,
  toDate,
  cashierUserId,
}) {
  if (!facilityId || !fromDate || !toDate || !cashierUserId) return 0;
  try {
    const [rows, posAccounts, reclassMap] = await Promise.all([
      db.sequelize.query(
        `SELECT ce.entry_id, ce.cost, ce.mode_of_payment, ce.bank_account_id
           FROM customer_entries ce
          WHERE ce.facilityId = :facilityId
            AND ce.type = 'deposit'
            AND ce.cost > 0
            AND ce.created_by = :cashierUserId
            AND ce.created_at >= :fromDate
            AND ce.created_at < DATE_ADD(:toDate, INTERVAL 1 DAY)
            AND LOWER(TRIM(ce.mode_of_payment)) = 'cash'
            AND ${COLLECTION_ENTRY_FILTER.replace(/\n/g, " ")}`,
        {
          replacements: {
            facilityId: String(facilityId),
            cashierUserId: String(cashierUserId),
            fromDate,
            toDate,
          },
          type: db.Sequelize.QueryTypes.SELECT,
        },
      ),
      loadPosTillAccounts(facilityId),
      loadCashToPosReclass({ facilityId, fromDate, toDate }),
    ]);
    let total = 0;
    for (const row of rows || []) {
      total += collectionSideAmounts(row, posAccounts.ids, reclassMap).cash;
    }
    return money(total);
  } catch (err) {
    console.warn("loadUserCollectedCash:", err.message);
    return 0;
  }
}

async function getUserCashToRetire({
  facilityId,
  date,
  userId,
}) {
  const empty = {
    collected: 0,
    transferred_in: 0,
    transferred_out: 0,
    spent: 0,
    handed: 0,
    retire: 0,
  };
  if (!facilityId || !date || !userId) return empty;
  const [collected, spend, handed, userTill] = await Promise.all([
    loadUserCollectedCash({
      facilityId,
      fromDate: date,
      toDate: date,
      cashierUserId: userId,
    }),
    loadTillSpend({
      facilityId,
      fromDate: date,
      toDate: date,
      cashierUserId: userId,
    }),
    loadHandedToSafe({
      facilityId,
      fromDate: date,
      toDate: date,
      cashierUserId: userId,
    }),
    loadTillUserTransfers({
      facilityId,
      fromDate: date,
      toDate: date,
      cashierUserId: userId,
    }),
  ]);
  const transferredIn = money(userTill.in?.cash);
  const transferredOut = money(userTill.out?.cash);
  const spent = money(spend.cash);
  return {
    collected: money(collected),
    transferred_in: transferredIn,
    transferred_out: transferredOut,
    spent,
    handed: money(handed.cash),
    retire: retireAfterHandIn(
      money(collected) + transferredIn,
      spent,
      handed.cash,
    ),
  };
}

/**
 * Imprest + Pay Bill spend for a till, optionally limited to one cashier.
 * Cash till also subtracts inter-bank / cash-to-bank transfers out
 * and user-to-user till transfers out.
 */
async function loadTillSpend({
  facilityId,
  fromDate,
  toDate,
  cashierUserId = null,
}) {
  const [imprest, payBills, cashTransfers, userTillTransfers] = await Promise.all([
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
    loadTillUserTransfers({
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
    userTillTransfers,
    cash: money(
      (imprest.cash || 0) +
        (payBills.cash || 0) +
        (cashTransfers.cash || 0) +
        (userTillTransfers.out?.cash || 0),
    ),
    card: money((imprest.card || 0) + (payBills.card || 0)),
    transfer: money((imprest.transfer || 0) + (payBills.transfer || 0)),
    lines: [
      ...(imprest.lines || []),
      ...(payBills.lines || []),
      ...(cashTransfers.lines || []),
      ...(userTillTransfers.out?.lines || []),
    ],
  };
}

module.exports = {
  money,
  classifyCollectionMode,
  classifyCollectionEntry,
  classifyTillExpense,
  loadPosTillAccounts,
  loadCashToPosReclass,
  collectionSideAmounts,
  loadTillExpenses,
  loadTillPayBills,
  loadTillCashTransfersOut,
  loadTillUserTransfers,
  loadTillSpend,
  loadHandedToSafe,
  loadUserCollectedCash,
  getUserCashToRetire,
  retireAfterHandIn,
  emptyTillBucket,
  ensureCashTransferUserColumns,
  USER_TILL_TRANSFER_TYPE,
};
