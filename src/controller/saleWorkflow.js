const db = require("../models");
const { Op } = require("sequelize");
const moment = require("moment");
const {
  getCustomerLedgerBalances,
  getCustomerLedgerBalancesMany,
} = require("../utils/customerLedgerBalances");
const {
  loadTillSpend,
  loadHandedToSafe,
  retireAfterHandIn,
  money: tillMoney,
  loadPosTillAccounts,
  loadCashToPosReclass,
  collectionSideAmounts,
} = require("../utils/tillCollections");
const { isWalkInCustomer, parseCreditLimitValue } = require("../utils/customerKind");
const { toBankAccountId } = require("../utils/bankAccountId");
const {
  SALE_WORKFLOW_STAGES,
  nextStageFor,
  stagesForPaymentType,
} = require("../models/sale_workflows");
const { notifySaleWorkflow } = require("../services/workflowMail");

function fireSaleWorkflowMail(row, actorUserId, extra = {}) {
  if (!row) return;
  const data = typeof row.toJSON === "function" ? row.toJSON() : row;
  void notifySaleWorkflow({
    facilityId: data.facility_id,
    actorUserId,
    saleCode: data.sale_code,
    status: data.status,
    paymentType: data.payment_type,
    customerName: data.customer_name,
    amount: data.amount,
    assignedCashierId: data.assigned_cashier_id,
    ...extra,
  });
}

function parseModeList(paymentModes) {
  return (Array.isArray(paymentModes) ? paymentModes : [])
    .map((m) => String(m || "").toLowerCase().trim())
    .filter(Boolean);
}

function modeListsEqual(a, b) {
  const left = [...new Set(parseModeList(a))].sort();
  const right = [...new Set(parseModeList(b))].sort();
  return (
    left.length === right.length && left.every((id, i) => id === right[i])
  );
}

/** Mode ids stored in history so Verification Points tabs follow a switch. */
function paymentModesForType(paymentType) {
  const pt = String(paymentType || "").toLowerCase().trim();
  if (pt === "credit_split") return ["credit", "cash", "transfer"];
  if (pt === "split") return ["cash", "transfer"];
  if (pt === "deposit" || pt === "apply_deposit" || pt === "apply deposit") {
    return ["deposit"];
  }
  if (pt === "apply_credit" || pt === "apply credit") {
    return ["apply_credit"];
  }
  if (pt === "card" || pt === "pos") return ["card"];
  if (pt === "transfer" || pt === "bank") return ["transfer"];
  if (pt === "credit") return ["credit"];
  if (pt === "cash") return ["cash"];
  return [];
}

function isDepositPaymentType(paymentType) {
  const t = String(paymentType || "").toLowerCase().trim();
  return (
    t === "deposit" ||
    t === "apply_deposit" ||
    t === "apply deposit" ||
    t === "apply_credit" ||
    t === "apply credit"
  );
}

function normalizePaymentType(modeOfPayment, isCashSale, paymentModes = []) {
  const modes = parseModeList(paymentModes);
  const m = String(modeOfPayment || "").toLowerCase().trim();
  const hasDeposit =
    modes.includes("deposit") ||
    m === "deposit" ||
    m === "apply_deposit" ||
    m === "apply deposit" ||
    (m.includes("deposit") && !m.includes("apply_credit"));
  const hasApplyCredit =
    modes.includes("apply_credit") ||
    m === "apply_credit" ||
    m === "apply credit";
  const hasCash = modes.includes("cash") || m === "cash";
  const hasTransfer =
    modes.includes("transfer") || m === "transfer" || m === "bank";
  const hasCard = modes.includes("card") || m === "card";
  const hasBankLike = hasTransfer || hasCard;

  // Apply Deposit / Apply Credit first whenever selected (including Cash / Transfer remainder).
  if (hasDeposit) return "deposit";
  if (hasApplyCredit) return "apply_credit";

  if (!isCashSale) {
    return "credit";
  }
  if (
    m === "credit_split" ||
    m === "credit+cash+transfer" ||
    m === "credit + cash + transfer" ||
    m === "credit_cash_transfer" ||
    (modes.includes("credit") && (hasCash || hasBankLike))
  ) {
    return "credit_split";
  }
  if (
    m === "split" ||
    m === "both" ||
    m === "cash+transfer" ||
    m === "cash_transfer" ||
    m === "cash + transfer" ||
    (hasCash && hasBankLike) ||
    (hasTransfer && hasCard)
  ) {
    return "split";
  }
  if (hasCard && !hasCash && !hasTransfer) return "card";
  if (m === "bank" || m === "transfer") return "transfer";
  if (m === "cash") return "cash";
  if (m === "card") return "card";
  return "cash";
}

function isSplitPaymentType(paymentType) {
  const t = String(paymentType || "").toLowerCase().trim();
  return (
    t === "split" ||
    t === "both" ||
    t === "cash+transfer" ||
    t === "cash_transfer" ||
    t === "cash + transfer" ||
    t === "credit_split" ||
    t === "credit+cash+transfer" ||
    t === "credit + cash + transfer" ||
    t === "credit_cash_transfer"
  );
}

function collectModeIdsFromRow(row) {
  const modes = [
    ...new Set([
      ...parseModeList(row?.payment_modes),
      ...paymentModesFromHistory(row?.history),
    ]),
  ];
  if (!modes.length) {
    const pt = String(row?.payment_type || "").toLowerCase().trim();
    if (pt === "credit_split") return ["credit", "cash", "transfer"];
    if (isSplitPaymentType(pt)) return ["cash", "transfer"];
    if (isDepositPaymentType(pt)) {
      return pt === "apply_credit" || pt === "apply credit"
        ? ["apply_credit"]
        : ["deposit"];
    }
    if (pt === "card") return ["card"];
    if (pt === "transfer" || pt === "bank") return ["transfer"];
    if (pt === "credit") return ["credit"];
    if (pt === "cash") return ["cash"];
  }
  return ["cash", "transfer", "card", "credit", "deposit", "apply_credit"].filter(
    (id) => modes.includes(id),
  );
}

/** Mixed modes (Cash + Transfer + Card + Credit + Deposit, etc.) collect in any order, any portion. */
function workflowCollectsAsSplit(row) {
  const pt = String(row?.payment_type || "").toLowerCase().trim();
  if (isSplitPaymentType(pt)) return true;
  const collect = collectModeIdsFromRow(row);
  if (collect.length > 1) return true;
  if (!isDepositPaymentType(pt)) return false;
  return (
    collect.includes("cash") ||
    collect.includes("transfer") ||
    collect.includes("card") ||
    collect.includes("credit")
  );
}

function inferCollectionSideFromSplits(splits) {
  const modes = (Array.isArray(splits) ? splits : []).map((s) =>
    String(s?.mode || "").toLowerCase().trim(),
  );
  const hasCash = modes.some((m) => m === "cash" || m === "c");
  const hasCard = modes.some((m) => m === "card");
  const hasBank = modes.some((m) =>
    ["bank", "transfer", "bank transfer"].includes(m),
  );
  if (hasCard && !hasCash && !hasBank) return "card";
  if (hasCash && !hasBank && !hasCard) return "cash";
  if (hasBank && !hasCash && !hasCard) return "transfer";
  return "";
}

function toMoney(value) {
  if (value && typeof value === "object") return 0;
  const n = Number(String(value ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

function historyHasDiscountApproved(history) {
  return normalizeHistory(history).some((h) =>
    String(h?.note || "")
      .toLowerCase()
      .includes("discount approved"),
  );
}

function historyHasDepositApplied(history) {
  return normalizeHistory(history).some((h) =>
    /deposit applied/i.test(String(h?.note || "")),
  );
}

function paymentModesFromHistory(history) {
  const list = normalizeHistory(history);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const modes = parseModeList(list[i]?.payment_modes);
    if (modes.length) return modes;
  }
  return [];
}

function remainderTypeAfterDeposit(modes) {
  const hasCash = modes.includes("cash");
  const hasTransfer = modes.includes("transfer");
  const hasCard = modes.includes("card");
  const hasCredit = modes.includes("credit");
  const bankLike = hasTransfer || hasCard;
  if (hasCredit && (hasCash || bankLike)) return "credit_split";
  if ((hasCash && bankLike) || (hasTransfer && hasCard)) return "split";
  if (hasCard && !hasCash && !hasTransfer) return "card";
  if (hasTransfer) return "transfer";
  if (hasCash) return "cash";
  if (hasCredit) return "credit";
  // Deposit-only (or no modes recorded): remainder is collected as cash.
  return "cash";
}

/** Credit was approved before the deposit was applied, so the sale ledger is still queued. */
function depositSkippedBeforeLedger(row) {
  if (!row || !isDepositPaymentType(row.payment_type)) return false;
  const status = String(row.status || "").toLowerCase();
  if (
    ![
      "invoice_separation",
      "credit_approved",
      "final_invoice",
      "payment_confirmed",
    ].includes(status)
  ) {
    return false;
  }
  const history = normalizeHistory(row.history);
  if (historyHasDepositApplied(history)) return false;
  return pendingSaleLedgerIndex(history) >= 0;
}

function historyHasCreditAfterDeposit(history) {
  return normalizeHistory(history).some((h) => {
    if (h?.credit_after_deposit === true) return true;
    const modes = parseModeList(h?.payment_modes);
    return (
      modes.includes("credit") &&
      (modes.includes("deposit") || modes.includes("apply_credit"))
    );
  });
}

function historyHasCollectAfterDeposit(history) {
  return normalizeHistory(history).some((h) => {
    if (h?.collect_after_deposit === true) return true;
    const modes = parseModeList(h?.payment_modes);
    return (
      (modes.includes("deposit") || modes.includes("apply_credit")) &&
      (modes.includes("cash") ||
        modes.includes("transfer") ||
        modes.includes("card"))
    );
  });
}

async function loadDiscountBySaleCode(facilityId, saleCodes) {
  const map = new Map();
  const codes = [...new Set((saleCodes || []).map((c) => String(c || "").trim()).filter(Boolean))];
  if (!facilityId || !codes.length) return map;

  if (db.CustomerEntry) {
    const rows = await db.CustomerEntry.findAll({
      where: {
        facilityId,
        type: "discount",
        receiptNo: { [Op.in]: codes },
      },
      attributes: ["receiptNo", "cost", "description"],
    });
    for (const r of rows) {
      const code = String(r.receiptNo || "").trim();
      if (!code) continue;
      const prev = map.get(code) || {
        discount_amount: 0,
        discount_label: "",
        has_discount: false,
      };
      prev.discount_amount += toMoney(r.cost);
      if (!prev.discount_label && r.description) {
        prev.discount_label = r.description;
      }
      prev.has_discount = prev.discount_amount > 0.009;
      map.set(code, prev);
    }
  }

  const missing = codes.filter((c) => !map.has(c));
  if (missing.length && db.Invoice) {
    try {
      const invoices = await db.sequelize.query(
        `SELECT invoice_ref, description
         FROM invoices
         WHERE facility_id = :facilityId
           AND invoice_ref IN (:codes)
           AND description LIKE '%Discount%'`,
        {
          replacements: { facilityId, codes: missing },
          type: db.Sequelize.QueryTypes.SELECT,
        },
      );
      for (const inv of invoices || []) {
        const code = String(inv.invoice_ref || "").trim();
        if (!code || map.has(code)) continue;
        const desc = String(inv.description || "");
        const parsed =
          desc.match(/Discount:[^()]*\(([\d,.]+)\)/i) ||
          desc.match(/Discount:\s*([\d,.]+)/i);
        const amt = parsed ? toMoney(parsed[1]) : 0;
        map.set(code, {
          discount_amount: amt,
          discount_label: desc,
          has_discount: true,
        });
      }
    } catch (_) {
      /* invoices table may not have description on all rows */
    }
  }
  return map;
}

function applyDiscountMeta(row, discountMap) {
  const info = discountMap.get(String(row.sale_code || "").trim()) || {};
  const discount_amount = toMoney(info.discount_amount);
  row.discount_amount = discount_amount;
  row.discount_label = info.discount_label || "";
  row.has_discount =
    Boolean(info.has_discount) ||
    discount_amount > 0.009 ||
    historyHasDiscountApproved(row.history);
  return row;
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
  if (history && typeof history === "object") {
    // Occasionally drivers return a single object instead of an array.
    return [history];
  }
  return [];
}

function pushHistory(history, status, userId, note, extra = null) {
  const list = [...normalizeHistory(history)];
  const entry = {
    status,
    at: new Date().toISOString(),
    by: userId || null,
    note: note || null,
  };
  if (extra && typeof extra === "object") {
    Object.assign(entry, extra);
  }
  list.push(entry);
  return list;
}

function pendingSaleLedgerIndex(history) {
  const list = normalizeHistory(history);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rows = list[i]?.pending_sale_ledger;
    if (Array.isArray(rows) && rows.length && !list[i].sale_gl_posted) {
      return i;
    }
  }
  return -1;
}

function queuePendingSaleLedger(history, ledgerEntries, userId) {
  if (!Array.isArray(ledgerEntries) || !ledgerEntries.length) return history;
  return pushHistory(
    history,
    "pending_sale_ledger",
    userId,
    "Sale ledger queued until verification is done",
    { pending_sale_ledger: ledgerEntries, sale_gl_posted: false },
  );
}

/**
 * Create Invoice does not post GL. Post the queued sale ledger the first time
 * verification completes (cashier confirm, credit approval, or apply deposit).
 */
/** A paid sale must still have its invoices row. Pro-bono (amount 0) has no invoice on purpose. */
async function missingSalesInvoiceMessage(facilityId, saleCode, amount, transaction) {
  if (!(Number(amount) > 0.009) || !facilityId || !saleCode || !db.Invoice) {
    return null;
  }
  const invoice = await db.Invoice.findOne({
    where: {
      facility_id: facilityId,
      invoice_ref: String(saleCode).trim(),
      type: "sales",
    },
    attributes: ["invoice_id"],
    transaction,
  });
  if (invoice) return null;
  return `Invoice ${saleCode} is not on the invoice list, so it cannot be collected or moved forward.`;
}

async function flushPendingSaleLedger(row, transaction) {
  if (!row) return { posted: false };
  const list = [...normalizeHistory(row.history)];
  const idx = pendingSaleLedgerIndex(list);
  if (idx < 0) return { posted: false };

  const existing = await db.GeneralLedger.findOne({
    where: {
      facility_id: row.facility_id,
      reference_number: row.sale_code,
    },
    transaction,
  });
  if (existing) {
    list[idx] = { ...list[idx], sale_gl_posted: true, pending_sale_ledger: [] };
    row.history = list;
    if (typeof row.changed === "function") row.changed("history", true);
    return { posted: false, already: true };
  }

  const entries = list[idx].pending_sale_ledger;
  await db.GeneralLedger.bulkCreate(entries, { transaction });
  list[idx] = { ...list[idx], sale_gl_posted: true, pending_sale_ledger: [] };
  row.history = pushHistory(
    list,
    row.status,
    row.updated_by || row.created_by,
    "Sale ledger posted after verification",
  );
  if (typeof row.changed === "function") row.changed("history", true);
  return { posted: true, count: entries.length };
}

function nextDayYmd(ymd) {
  return moment(ymd, "YYYY-MM-DD").add(1, "day").format("YYYY-MM-DD");
}

function sqlDayStart(ymd) {
  return `${ymd} 00:00:00`;
}

function sqlDayEndExclusive(ymd) {
  return `${nextDayYmd(ymd)} 00:00:00`;
}

/** Index-friendly "this calendar day" filter (avoids DATE(col)). */
function activeOnDayWhere(ymd) {
  const start = sqlDayStart(ymd);
  const end = sqlDayEndExclusive(ymd);
  return {
    [Op.or]: [
      { created_at: { [Op.gte]: start, [Op.lt]: end } },
      { updated_at: { [Op.gte]: start, [Op.lt]: end } },
    ],
  };
}

function withActiveOnDay(clause, ymd) {
  return {
    ...clause,
    [Op.and]: [
      ...(Array.isArray(clause[Op.and])
        ? clause[Op.and]
        : clause[Op.and]
          ? [clause[Op.and]]
          : []),
      activeOnDayWhere(ymd),
    ],
  };
}

function creditCheckFromParts(
  customer,
  bals,
  extraAmount,
  thisAr = 0,
) {
  const extra = Math.max(0, Number(extraAmount) || 0);
  if (isWalkInCustomer(customer)) {
    return {
      creditLimit: 0,
      outstanding: 0,
      extra,
      projected: extra,
      available: 0,
      unlimited: false,
      overLimit: extra > 0.009,
    };
  }
  const parsedLimit = parseCreditLimitValue(customer?.credit_limit);
  const unlimited = parsedLimit == null;
  const creditLimit = parsedLimit ?? 0;
  let outstanding = Math.max(0, Number(bals?.receivables) || 0);
  outstanding = Math.max(0, Number((outstanding - (Number(thisAr) || 0)).toFixed(2)));
  const projected = Number((outstanding + extra).toFixed(2));
  const available = unlimited
    ? null
    : Math.max(0, Number((creditLimit - outstanding).toFixed(2)));
  return {
    creditLimit,
    outstanding,
    extra,
    projected,
    available,
    unlimited,
    overLimit: !unlimited && projected > creditLimit + 0.01,
  };
}

function applyCreditCheckFields(row, check) {
  row.credit_limit = check.creditLimit;
  row.credit_outstanding = check.outstanding;
  row.credit_available = check.available;
  row.credit_projected = check.projected;
  row.credit_unlimited = check.unlimited;
  row.credit_over_limit = check.overLimit;
}

async function loadCreditLimitParts(facilityId, customerNos, invoiceRefs = []) {
  const nos = [
    ...new Set(
      (customerNos || []).map((n) => String(n || "").trim()).filter(Boolean),
    ),
  ];
  const refs = [
    ...new Set(
      (invoiceRefs || []).map((n) => String(n || "").trim()).filter(Boolean),
    ),
  ];
  const customerByNo = new Map();
  if (facilityId && nos.length && db.Customer) {
    const customers = await db.Customer.findAll({
      where: { facilityId, customerNo: { [Op.in]: nos } },
      attributes: ["customerNo", "credit_limit", "customer_type"],
      raw: true,
    });
    for (const c of customers || []) {
      customerByNo.set(String(c.customerNo), c);
    }
  }
  const balsMap = await getCustomerLedgerBalancesMany(facilityId, nos);
  const arByRef = new Map();
  if (facilityId && refs.length) {
    const rows = await db.sequelize.query(
      `SELECT reference_number AS invoice_ref,
              COALESCE(SUM(
                CASE WHEN type IN ('receivable', 'recevable') THEN dr - cr ELSE 0 END
              ), 0) AS ar
       FROM general_ledger
       WHERE facility_id = :facilityId
         AND reference_number IN (:refs)
         AND type IN ('receivable', 'recevable')
       GROUP BY reference_number`,
      {
        replacements: { facilityId, refs },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    for (const row of rows || []) {
      arByRef.set(
        String(row.invoice_ref || "").trim(),
        Math.max(0, parseFloat(row.ar) || 0),
      );
    }
  }
  return { customerByNo, balsMap, arByRef };
}

/** AR outstanding vs customer.credit_limit. Null = not enforced. 0 = no credit. */
async function invoiceReceivableOnLedger(facilityId, invoiceRef) {
  if (!invoiceRef) return 0;
  const rows = await db.sequelize.query(
    `SELECT COALESCE(SUM(CASE
        WHEN LOWER(COALESCE(type, '')) IN ('receivable', 'recevable')
        THEN dr - cr ELSE 0 END), 0) AS ar
     FROM general_ledger
     WHERE facility_id = :facilityId
       AND reference_number = :invoiceRef`,
    {
      replacements: { facilityId, invoiceRef },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
  return Math.max(0, parseFloat(rows[0]?.ar) || 0);
}

async function getCreditLimitCheck(
  facilityId,
  customerNo,
  { extraAmount = 0, excludeInvoiceRef = null } = {},
) {
  const empty = {
    creditLimit: 0,
    outstanding: 0,
    extra: 0,
    projected: 0,
    available: null,
    unlimited: true,
    overLimit: false,
  };
  if (!facilityId || !customerNo) return empty;

  const customer = await db.Customer.findOne({
    where: { customerNo, facilityId },
    attributes: ["credit_limit", "customer_type"],
    raw: true,
  });
  if (isWalkInCustomer(customer)) {
    const extra = Math.max(0, Number(extraAmount) || 0);
    return {
      creditLimit: 0,
      outstanding: 0,
      extra,
      projected: extra,
      available: 0,
      unlimited: false,
      overLimit: extra > 0.009,
    };
  }
  const parsedLimit = parseCreditLimitValue(customer?.credit_limit);
  const unlimited = parsedLimit == null;
  const creditLimit = parsedLimit ?? 0;
  const { receivables } = await getCustomerLedgerBalances(
    facilityId,
    customerNo,
  );
  let outstanding = receivables;
  if (excludeInvoiceRef) {
    const thisAr = await invoiceReceivableOnLedger(
      facilityId,
      excludeInvoiceRef,
    );
    outstanding = Math.max(0, Number((outstanding - thisAr).toFixed(2)));
  }
  const extra = Math.max(0, Number(extraAmount) || 0);
  const projected = Number((outstanding + extra).toFixed(2));
  const available = unlimited
    ? null
    : Math.max(0, Number((creditLimit - outstanding).toFixed(2)));
  const overLimit = !unlimited && projected > creditLimit + 0.01;
  return {
    creditLimit,
    outstanding,
    extra,
    projected,
    available,
    unlimited,
    overLimit,
  };
}

async function assertCreditLimitMessage(
  facilityId,
  customerNo,
  opts = {},
) {
  const check = await getCreditLimitCheck(facilityId, customerNo, opts);
  if (!check.overLimit) return null;
  const thisBit =
    check.extra > 0.009 ? `, This invoice: ${check.extra.toFixed(2)}` : "";
  return `Credit limit exceeded. Limit: ${check.creditLimit.toFixed(
    2,
  )}, Other outstanding: ${check.outstanding.toFixed(
    2,
  )}${thisBit}, Projected: ${check.projected.toFixed(2)}`;
}

/** Latest unresolved payment-mode switch request from history. */
function getPendingPaymentMode(history) {
  const list = normalizeHistory(history);
  let pending = null;
  for (const h of list) {
    if (h?.pending_payment_mode?.to) pending = h.pending_payment_mode;
    if (h?.pending_payment_mode_resolved) pending = null;
  }
  return pending;
}

/** Paid / Invoice Separation queue — warehouse must not see packs yet. */
const SEPARATION_QUEUE_STATUSES = [
  "payment_confirmed",
  "invoice_separation",
  "credit_approved",
  "final_invoice",
];

const WAREHOUSE_COLLECT_STATUSES = ["warehouse_picking", "dual_signature"];
const WAREHOUSE_VISIBLE_STATUSES = new Set([
  ...WAREHOUSE_COLLECT_STATUSES,
  "goods_released",
  "completed",
]);

function isSeparationQueueStatus(status) {
  return SEPARATION_QUEUE_STATUSES.includes(String(status || ""));
}

function historyHasPaymentConfirmed(history) {
  return normalizeHistory(history).some(
    (h) => String(h?.status || "") === "payment_confirmed",
  );
}

function normalizeSpecialPaymentType(rawType) {
  let paymentType = String(rawType || "")
    .toLowerCase()
    .trim();
  if (paymentType === "bank") paymentType = "transfer";
  if (paymentType === "pos") paymentType = "card";
  if (
    paymentType === "both" ||
    paymentType === "cash+transfer" ||
    paymentType === "cash + transfer"
  ) {
    paymentType = "split";
  }
  return paymentType;
}

/**
 * Apply a payment_type change and related status transitions on a workflow row.
 * Mutates row; caller saves.
 */
async function applyPaymentTypeToWorkflow(
  row,
  {
    facilityId,
    paymentType,
    updated_by,
    note,
    paymentModes = null,
  },
  transaction,
) {
  const prevType = normalizeSpecialPaymentType(row.payment_type);
  const requested = parseModeList(paymentModes);
  const modes = requested.length ? requested : paymentModesForType(paymentType);

  const statusNorm = String(row.status || "").toLowerCase();
  const reversed =
    statusNorm === "reversed" || statusNorm === "cancelled";
  const alreadyPaid =
    reversed ||
    historyHasPaymentConfirmed(row.history) ||
    POST_COLLECTION_STATUSES.has(statusNorm);

  const postedSwitchable = new Set([
    "cash",
    "transfer",
    "bank",
    "card",
    "split",
  ]);
  if (alreadyPaid && !postedSwitchable.has(paymentType)) {
    return {
      changed: false,
      skipped: true,
      reason:
        "Paid or reversed invoices can only switch between Cash, Transfer, POS, or Cash + Transfer.",
    };
  }

  const pendingBefore = getPendingPaymentMode(row.history);
  const modeMeta = {
    payment_modes: modes,
    pending_payment_mode_resolved: true,
  };

  if (prevType === paymentType) {
    const currentModes = paymentModesFromHistory(normalizeHistory(row.history));
    const pendingMode = getPendingPaymentMode(row.history);
    if (
      modeListsEqual(modes, currentModes) &&
      !pendingMode &&
      row.status !== "awaiting_payment_mode_approval"
    ) {
      return { changed: false, skipped: false };
    }
    row.history = pushHistory(
      row.history,
      row.status,
      updated_by,
      note || `Payment mode confirmed as ${paymentType}`,
      modeMeta,
    );
    row.updated_by = updated_by || row.updated_by;
    if (row.status !== "awaiting_payment_mode_approval") {
      return { changed: true, skipped: false };
    }
    // Fall through so approval of a same-type mix (e.g. cash-only vs split)
    // still moves the invoice off awaiting_payment_mode_approval.
  } else {
    row.payment_type = paymentType;
    row.history = pushHistory(
      row.history,
      row.status,
      updated_by,
      note ||
        `Payment mode switched from ${prevType || "—"} to ${paymentType}`,
      modeMeta,
    );
  }

  const earlyCashier = new Set([
    "submitted",
    "awaiting_payment",
    "awaiting_cashier_confirm",
    "awaiting_credit_approval",
    "awaiting_discount_approval",
    "awaiting_payment_mode_approval",
    "awaiting_payment_method",
  ]);
  const earlyWarehouse = new Set([
    "invoice_separation",
    "credit_approved",
    "final_invoice",
    "payment_confirmed",
  ]);
  const paidLike = new Set([
    "cash",
    "transfer",
    "bank",
    "card",
    "split",
    "credit_split",
  ]);

  if (
    paymentType === "warehouse" &&
    earlyCashier.has(row.status) &&
    !alreadyPaid
  ) {
    row.status = "invoice_separation";
    row.hold_overnight = false;
    row.history = pushHistory(
      row.history,
      "invoice_separation",
      updated_by,
      "Warehouse treatment — ready for separation",
      modeMeta,
    );
    await ensureSaleFulfillments(
      {
        facilityId,
        saleCode: row.sale_code,
        createdBy: updated_by,
      },
      transaction,
    );
  }

  if (
    paymentType === "credit" &&
    (earlyCashier.has(row.status) || earlyWarehouse.has(row.status)) &&
    !alreadyPaid
  ) {
    // Credit must always wait for Credit Approval before Invoice Separation
    row.status = "awaiting_credit_approval";
    row.history = pushHistory(
      row.history,
      "awaiting_credit_approval",
      updated_by,
      "Switched to credit — must be approved on Credit tab before Invoice Separation",
      modeMeta,
    );
  }

  if (
    (paymentType === "deposit" || paymentType === "apply_credit") &&
    earlyCashier.has(row.status) &&
    !alreadyPaid
  ) {
    const applyLabel =
      paymentType === "apply_credit" ? "Apply Credit" : "Apply Deposit";
    row.status = "awaiting_payment";
    row.history = pushHistory(
      row.history,
      "awaiting_payment",
      updated_by,
      `Switched to ${applyLabel} — apply customer balance before collection or credit approval`,
      modeMeta,
    );
  }

  if (
    paidLike.has(paymentType) &&
    paymentType !== "credit" &&
    (earlyWarehouse.has(row.status) ||
      row.status === "awaiting_credit_approval" ||
      earlyCashier.has(row.status))
  ) {
    if (alreadyPaid) {
      // Payment already collected — stay on Invoice Separation.
    } else if (
      row.status !== "awaiting_discount_approval" &&
      row.status !== "awaiting_cashier_confirm"
    ) {
      row.status = "awaiting_cashier_confirm";
      row.history = pushHistory(
        row.history,
        "awaiting_cashier_confirm",
        updated_by,
        `Switched to ${paymentType} — awaiting cashier`,
        modeMeta,
      );
    }
  }

  // Paid sales that were parked on awaiting_payment_mode_approval stay
  // on the Invoice Separation queue after the switch is applied.
  if (
    alreadyPaid &&
    row.status === "awaiting_payment_mode_approval"
  ) {
    const restore = pendingBefore?.previous_status;
    row.status = isSeparationQueueStatus(restore)
      ? restore
      : "invoice_separation";
  }

  row.updated_by = updated_by || row.updated_by;
  return { changed: true, skipped: false };
}

/** Latest credit remainder payload from Credit + Cash + Transfer flow. */
function getCreditRemainderFromHistory(history) {
  const list = normalizeHistory(history);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const cr = list[i]?.credit_remainder;
    if (cr && Number(cr.remainder) > 0) return cr;
  }
  return null;
}

/** Track partial Cash + Transfer + Card collections on split invoices. */
function getSplitCollectionProgress(history) {
  const list = normalizeHistory(history);
  let cash = 0;
  let transfer = 0;
  let card = 0;
  let cash_by = null;
  let transfer_by = null;
  let card_by = null;
  let cash_by_name = null;
  let transfer_by_name = null;
  let card_by_name = null;
  let cash_at = null;
  let transfer_at = null;
  let card_at = null;
  for (const h of list) {
    const side = String(h?.collection?.side || "").toLowerCase();
    const amt = Number(h?.collection?.amount) || 0;
    if (!amt) continue;
    const byName =
      h?.collection?.by_name ||
      h?.by_name ||
      null;
    if (side === "cash") {
      cash += amt;
      cash_by = h.by || cash_by;
      if (byName) cash_by_name = byName;
      cash_at = h.at || cash_at;
    } else if (side === "card") {
      card += amt;
      card_by = h.by || card_by;
      if (byName) card_by_name = byName;
      card_at = h.at || card_at;
    } else if (side === "transfer" || side === "bank") {
      transfer += amt;
      transfer_by = h.by || transfer_by;
      if (byName) transfer_by_name = byName;
      transfer_at = h.at || transfer_at;
    }
  }
  const collected_total = Number((cash + transfer + card).toFixed(2));
  const creditRem = getCreditRemainderFromHistory(history);
  const creditFromHistory =
    creditRem != null ? Number(creditRem.remainder) || 0 : null;
  let creditAllocated = 0;
  let depositApplied = 0;
  for (const h of list) {
    if (h?.credit_allocation?.amount != null) {
      creditAllocated += Number(h.credit_allocation.amount) || 0;
    }
    if (h?.deposit_application?.amount != null) {
      depositApplied += Number(h.deposit_application.amount) || 0;
    }
  }
  creditAllocated = Number(creditAllocated.toFixed(2));
  return {
    cash: Number(cash.toFixed(2)),
    transfer: Number(transfer.toFixed(2)),
    card: Number(card.toFixed(2)),
    cash_done: cash > 0.05,
    transfer_done: transfer > 0.05,
    card_done: card > 0.05,
    cash_by,
    transfer_by,
    card_by,
    cash_by_name,
    transfer_by_name,
    card_by_name,
    cash_at,
    transfer_at,
    card_at,
    collected_total,
    credit_allocated: Number(creditAllocated.toFixed(2)),
    deposit_applied: Number(depositApplied.toFixed(2)),
    credit:
      creditFromHistory != null
        ? Number(creditFromHistory.toFixed(2))
        : creditAllocated > 0.05
          ? Number(creditAllocated.toFixed(2))
          : null,
    original_amount:
      creditRem?.original_amount != null
        ? Number(creditRem.original_amount)
        : null,
  };
}

/** Attach split/credit progress for credit_split and credit-remainder rows. */
function buildSplitProgressForRow(plain) {
  const pt = String(plain?.payment_type || "").toLowerCase();
  const progress = getSplitCollectionProgress(plain?.history);
  const creditRem = getCreditRemainderFromHistory(plain?.history);
  const amountDue = Number(plain?.amount) || 0;
  if (pt === "credit_split") {
    const unpaid = Number(
      (amountDue - (progress.collected_total || 0)).toFixed(2),
    );
    const allocated = Number(progress.credit_allocated) || 0;
    const modes = collectModeIdsFromRow(plain);
    const paidSideOpen =
      (modes.includes("cash") && !progress.cash_done) ||
      (modes.includes("transfer") && !progress.transfer_done) ||
      (modes.includes("card") && !progress.card_done);

    // Credit is the remainder after cash/transfer/card — do not treat the full
    // unpaid invoice as credit exposure while those sides are still open.
    let credit = 0;
    if (allocated > 0.05) {
      credit = allocated;
    } else if (progress.credit != null && Number(progress.credit) > 0.05) {
      credit = Number(progress.credit);
    } else if (!paidSideOpen && unpaid > 0.05) {
      credit = unpaid;
    }

    const unsettled = Number(
      (
        unpaid -
        (allocated > 0.05 ? allocated : 0)
      ).toFixed(2),
    );
    return {
      ...progress,
      credit: Number(credit.toFixed(2)),
      credit_pending_collection: false,
      credit_remainder_open: Boolean(unsettled > 0.05),
      original_amount: amountDue,
    };
  }
  if (pt === "credit" && (creditRem || progress.collected_total > 0.05)) {
    return {
      ...progress,
      credit:
        progress.credit != null
          ? progress.credit
          : Number(amountDue.toFixed(2)),
      original_amount:
        progress.original_amount != null
          ? progress.original_amount
          : Number(
              (
                (progress.collected_total || 0) + amountDue
              ).toFixed(2),
            ),
    };
  }
  if (isSplitPaymentType(pt) || isDepositPaymentType(pt) || workflowCollectsAsSplit(plain)) {
    return progress;
  }
  return null;
}

/** Persist workflow history JSON (Sequelize may miss nested mutations). */
function setWorkflowHistory(row, nextHistory) {
  const value = normalizeHistory(nextHistory);
  row.set("history", value);
  if (typeof row.changed === "function") {
    row.changed("history", true);
  }
}

function normalizeSaleCode(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .trim();
}

function saleCodesMatch(a, b) {
  return normalizeSaleCode(a).toUpperCase() === normalizeSaleCode(b).toUpperCase();
}

function invoiceNumberPrefix(value) {
  const code = normalizeSaleCode(value).toUpperCase();
  const withPrefix = /^\d{3,}$/.test(code) ? `INV-${code}` : code;
  if (!/^INV-\d{3,}$/.test(withPrefix)) return "";
  return withPrefix;
}

const POST_COLLECTION_STATUSES = new Set([
  "payment_confirmed",
  "credit_approved",
  "invoice_separation",
  "final_invoice",
  "warehouse_picking",
  "dual_signature",
  "goods_released",
  "completed",
  "cancelled",
  "reversed",
]);

function processorLabelFromHistory(history) {
  const list = normalizeHistory(history);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const h = list[i];
    const named = String(h?.collection?.by_name || h?.by_name || "").trim();
    if (named) return named;
    const note = String(h?.note || "");
    const collectedBy = note.match(/\sby\s+([^.,;]+)/i);
    if (collectedBy?.[1]) {
      const who = collectedBy[1].replace(/\s+/g, " ").trim();
      if (who && who.length < 80) return who;
    }
  }
  return null;
}

function alreadyProcessedCollection(row) {
  if (!row) return null;
  const status = String(row.status || "").toLowerCase();
  if (!POST_COLLECTION_STATUSES.has(status)) return null;
  const who = processorLabelFromHistory(row.history);
  const reversed = status === "cancelled" || status === "reversed";
  const code = normalizeSaleCode(row.sale_code);
  return {
    already_processed: true,
    collectable: false,
    processed_by: who,
    status,
    message: reversed
      ? `Invoice ${code} has been reversed and cannot be processed.`
      : who
        ? `This invoice is already processed by ${who}.`
        : "This invoice is already processed.",
  };
}

function alreadyProcessedHttpBody(processed) {
  return {
    success: false,
    already_processed: true,
    code: "ALREADY_PROCESSED",
    message: processed?.message || "This invoice is already processed.",
    processed_by: processed?.processed_by || null,
  };
}

exports.alreadyProcessedCollection = alreadyProcessedCollection;

async function findLockedWorkflowForCollection({
  facilityId,
  saleCode,
  workflowId,
  transaction,
}) {
  const code = normalizeSaleCode(saleCode);
  if (!facilityId || !code) {
    return { error: "facilityId and saleCode are required", status: 400 };
  }
  const where = { facility_id: facilityId, sale_code: code };
  const id = parseInt(workflowId, 10);
  if (Number.isFinite(id) && id > 0) {
    where.id = id;
  }
  const row = await db.SaleWorkflow.findOne({
    where,
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!row) {
    return { error: `Invoice ${code} was not found`, status: 404 };
  }
  if (!saleCodesMatch(row.sale_code, code)) {
    return {
      error: `Invoice mismatch — collection was not applied to ${code}`,
      status: 409,
    };
  }
  const processed = alreadyProcessedCollection(row);
  if (processed) {
    return {
      error: processed.message,
      status: 409,
      already_processed: true,
      code: "ALREADY_PROCESSED",
      processed_by: processed.processed_by,
    };
  }
  return { row };
}

function saleWorkflowByInvoiceWhere(facilityId, saleCode) {
  const code = normalizeSaleCode(saleCode);
  return { facility_id: facilityId, sale_code: code };
}

async function persistLockedWorkflow(row, transaction) {
  if (!row) {
    throw new Error("Invoice was not found");
  }
  const facilityId = row.facility_id;
  const saleCode = row.sale_code;
  if (!facilityId || !normalizeSaleCode(saleCode)) {
    throw new Error("Invoice was not found");
  }
  if (typeof row.changed === "function") {
    row.changed("history", true);
  }
  // Persist by unique invoice identity only. Never WHERE id alone — legacy
  // rows can share id 0, which would rewrite every matching invoice.
  const where = { facility_id: facilityId, sale_code: saleCode };
  const [affected] = await db.SaleWorkflow.update(
    {
      status: row.status,
      history: row.history,
      hold_overnight: row.hold_overnight,
      updated_by: row.updated_by,
      notes: row.notes,
      amount: row.amount,
      payment_type: row.payment_type,
      assigned_cashier_id: row.assigned_cashier_id,
      assigned_cashier_name: row.assigned_cashier_name,
    },
    {
      where,
      transaction,
    },
  );
  if (!affected) {
    throw new Error(
      `Invoice mismatch — collection was not applied to ${saleCode}`,
    );
  }
}

function stageMeta(statusId) {
  return SALE_WORKFLOW_STAGES.find((s) => s.id === statusId) || null;
}

/**
 * Resolve a line branch id from store / customer fields.
 */
function resolveLineBranchId(...candidates) {
  for (const raw of candidates) {
    const bid = parseInt(raw, 10);
    if (Number.isFinite(bid) && bid > 0) return bid;
  }
  return 0;
}

/**
 * Build branch packs from store_entries (and customer_entries fallback).
 * One pack per distinct store/branch involved in the sale.
 */
function storeEntryMatchesCustomerLine(entry, lines) {
  const sku = String(entry.product_id || "").trim();
  const qty = Number(entry.qty_out || 0);
  const by = String(entry.inserted_by || "").trim();
  const branch = resolveLineBranchId(entry.branchId, entry.branch_id);
  return lines.some((line) => {
    if (String(line.link_id || "").trim() !== sku) return false;
    if (Math.abs(Number(line.qty_out || 0) - qty) >= 0.001) return false;
    const lineBy = String(line.created_by || "").trim();
    if (lineBy && by && lineBy !== by) return false;
    const lineBranch = resolveLineBranchId(line.branch_id, line.branchId);
    if (lineBranch > 0 && branch > 0 && lineBranch !== branch) return false;
    return true;
  });
}

async function ensureSaleFulfillments(
  { facilityId, saleCode, createdBy, customerNo },
  transaction,
) {
  if (!db.SaleFulfillment || !db.SaleFulfillmentLine) {
    return [];
  }

  const customerLines =
    db.CustomerEntry
      ? await db.CustomerEntry.findAll({
          where: {
            facilityId,
            receiptNo: saleCode,
            type: { [Op.in]: ["sales", "service", "pro-bono"] },
          },
          transaction,
        })
      : [];

  // A shared invoice number can hold two sales. Separation follows the
  // customer on this workflow, not every product still tagged with the number.
  const distinctCustomers = [
    ...new Set(
      customerLines
        .map((line) => String(line.customerNo || "").trim())
        .filter(Boolean),
    ),
  ];
  let ownerNo = String(customerNo || "").trim();
  if (!ownerNo && distinctCustomers.length > 1 && db.SaleWorkflow) {
    const workflow = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: saleCode },
      attributes: ["customer_no"],
      transaction,
    });
    ownerNo = String(workflow?.customer_no || "").trim();
  }
  const ownedLines =
    ownerNo && distinctCustomers.length > 1
      ? customerLines.filter(
          (line) => String(line.customerNo || "").trim() === ownerNo,
        )
      : customerLines;

  const customerBranchBySku = new Map();
  for (const line of ownedLines) {
    const sku = String(line.link_id || "").trim();
    if (!sku) continue;
    const bid = resolveLineBranchId(line.branch_id, line.branchId);
    if (bid > 0 && !customerBranchBySku.has(sku)) {
      customerBranchBySku.set(sku, bid);
    }
  }

  const storeEntries = db.StoreEntry
    ? await db.StoreEntry.findAll({
        where: {
          facilityId,
          reference_number: saleCode,
          qty_out: { [Op.gt]: 0 },
        },
        transaction,
      })
    : [];

  const scopedStoreEntries =
    ownedLines === customerLines
      ? storeEntries
      : storeEntries.filter((entry) =>
          storeEntryMatchesCustomerLine(entry, ownedLines),
        );

  const byBranch = new Map();

  if (scopedStoreEntries.length) {
    const productIds = [
      ...new Set(scopedStoreEntries.map((e) => e.product_id).filter(Boolean)),
    ];
    const products = productIds.length
      ? await db.Product.findAll({
          where: { facility_id: facilityId, sku: productIds },
          attributes: ["sku", "name"],
          transaction,
        })
      : [];
    const nameBySku = new Map(products.map((p) => [p.sku, p.name]));

    for (const entry of scopedStoreEntries) {
      const sku = String(entry.product_id || "").trim();
      const bid = resolveLineBranchId(
        entry.branchId,
        entry.branch_id,
        customerBranchBySku.get(sku),
      );
      if (!byBranch.has(bid)) byBranch.set(bid, []);
      byBranch.get(bid).push({
        product_id: entry.product_id,
        item_name: nameBySku.get(entry.product_id) || entry.product_id,
        qty: Number(entry.qty_out || 0),
        store_entry_id: entry.id || null,
      });
    }
  }

  // Prefer customer line branches when store stock collapsed everything to 0
  const storeOnlyZero =
    byBranch.size > 0 &&
    [...byBranch.keys()].every((bid) => Number(bid) === 0);
  const customerHasRealBranches = [...customerBranchBySku.values()].some(
    (bid) => bid > 0,
  );

  if ((!byBranch.size || storeOnlyZero) && ownedLines.length) {
    if (!byBranch.size || customerHasRealBranches) {
      byBranch.clear();
      for (const line of ownedLines) {
        const bid = resolveLineBranchId(line.branch_id, line.branchId);
        if (!byBranch.has(bid)) byBranch.set(bid, []);
        byBranch.get(bid).push({
          product_id: line.link_id,
          item_name: line.description,
          qty: Number(line.qty_out || 0),
          store_entry_id: null,
        });
      }
    }
  }

  if (!byBranch.size) {
    const existing = await db.SaleFulfillment.findAll({
      where: { facility_id: facilityId, sale_code: saleCode },
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
      transaction,
    });
    if (existing.length) return existing;
    return [];
  }

  return createFulfillmentsFromGroups({
    facilityId,
    saleCode,
    createdBy,
    byBranch,
    transaction,
  });
}

async function createFulfillmentsFromGroups({
  facilityId,
  saleCode,
  createdBy,
  byBranch,
  transaction,
}) {
  const realBranchIds = [...byBranch.keys()].filter((bid) => Number(bid) > 0);

  // Drop obsolete unassigned (B0) pending packs when real store packs exist
  if (realBranchIds.length && db.SaleFulfillment) {
    const orphanZero = await db.SaleFulfillment.findAll({
      where: {
        facility_id: facilityId,
        sale_code: saleCode,
        branch_id: 0,
        status: "pending",
      },
      transaction,
    });
    for (const pack of orphanZero) {
      if (db.SaleFulfillmentLine) {
        await db.SaleFulfillmentLine.destroy({
          where: { fulfillment_id: pack.id },
          transaction,
        });
      }
      await pack.destroy({ transaction });
    }
  }

  const results = [];
  for (const [branchId, lines] of byBranch.entries()) {
    const bid = Number(branchId) > 0 ? Number(branchId) : 0;
    const packCode = `${saleCode}-B${bid || "0"}`;
    const [row, created] = await db.SaleFulfillment.findOrCreate({
      where: {
        facility_id: facilityId,
        sale_code: saleCode,
        branch_id: bid,
      },
      defaults: {
        facility_id: facilityId,
        sale_code: saleCode,
        branch_id: bid,
        pack_code: packCode,
        status: "pending",
        created_by: createdBy || null,
        updated_by: createdBy || null,
      },
      transaction,
    });

    const existingLines = created
      ? []
      : await db.SaleFulfillmentLine.findAll({
          where: { fulfillment_id: row.id },
          transaction,
        });

    const lineSignature = (list) =>
      list
        .map(
          (l) =>
            `${String(l.product_id || "")}:${Number(l.qty)}:${String(
              l.item_name || "",
            )}`,
        )
        .sort()
        .join("|");
    const pendingUntouched =
      String(row.status || "") === "pending" &&
      existingLines.every((l) => Number(l.qty_collected || 0) === 0);
    const linesChanged =
      lineSignature(existingLines) !== lineSignature(lines);

    // Create lines on first insert, or refresh a pending pack that still
    // contains another customer's products from a shared invoice number.
    if (
      created ||
      (pendingUntouched && (!existingLines.length || linesChanged))
    ) {
      if (!created) {
        await db.SaleFulfillmentLine.destroy({
          where: { fulfillment_id: row.id },
          transaction,
        });
      }
      await db.SaleFulfillmentLine.bulkCreate(
        lines.map((l) => ({
          fulfillment_id: row.id,
          product_id: l.product_id || null,
          item_name: l.item_name || null,
          qty: l.qty,
          qty_collected: 0,
          store_entry_id: l.store_entry_id || null,
        })),
        { transaction },
      );
    }

    const withLines = await db.SaleFulfillment.findByPk(row.id, {
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
      transaction,
    });
    results.push(withLines);
  }

  const keepBranchIds = new Set(
    [...byBranch.keys()].map((bid) => (Number(bid) > 0 ? Number(bid) : 0)),
  );
  const pendingPacks = await db.SaleFulfillment.findAll({
    where: {
      facility_id: facilityId,
      sale_code: saleCode,
      status: "pending",
    },
    transaction,
  });
  for (const pack of pendingPacks) {
    const bid = Number(pack.branch_id) > 0 ? Number(pack.branch_id) : 0;
    if (keepBranchIds.has(bid)) continue;
    const packLines = db.SaleFulfillmentLine
      ? await db.SaleFulfillmentLine.findAll({
          where: { fulfillment_id: pack.id },
          transaction,
        })
      : [];
    if (packLines.some((line) => Number(line.qty_collected || 0) > 0)) {
      continue;
    }
    if (db.SaleFulfillmentLine) {
      await db.SaleFulfillmentLine.destroy({
        where: { fulfillment_id: pack.id },
        transaction,
      });
    }
    await pack.destroy({ transaction });
  }

  // Return packs sorted by branch for stable Copy N of M display
  results.sort(
    (a, b) => Number(a.branch_id || 0) - Number(b.branch_id || 0),
  );
  return results;
}

function parseBranchIdParam(value) {
  return [
    ...new Set(
      (Array.isArray(value) ? value : [value])
        .filter((v) => v != null && String(v).trim() && String(v) !== "all")
        .flatMap((v) => String(v).split(","))
        .map((v) => parseInt(String(v).trim(), 10))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
}

async function assignedWarehouseIds(userId, facilityId) {
  if (!userId) return [];
  try {
    const rows = await db.sequelize.query(
      `SELECT branch_id
         FROM user_branches
        WHERE user_id = :userId
          AND (facility_id = :facilityId OR facility_id IS NULL)`,
      {
        replacements: {
          userId: String(userId),
          facilityId: facilityId || null,
        },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    const ids = (rows || [])
      .map((r) => parseInt(r.branch_id, 10))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (ids.length) return [...new Set(ids)];
  } catch (err) {
    console.warn("assignedWarehouseIds user_branches:", err.message);
  }
  try {
    const rows = await db.sequelize.query(
      `SELECT branchId FROM users WHERE id = :userId LIMIT 1`,
      {
        replacements: { userId: String(userId) },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    const bid = parseInt(rows?.[0]?.branchId, 10);
    if (Number.isFinite(bid) && bid > 0) return [bid];
  } catch (err) {
    console.warn("assignedWarehouseIds users.branchId:", err.message);
  }
  return [];
}

/** Warehouses this user may see. Assigned staff are locked to theirs. */
async function warehouseScopeBranchIds({ facilityId, userId, branchIdQuery }) {
  const assigned = await assignedWarehouseIds(userId, facilityId);
  const requested = parseBranchIdParam(branchIdQuery);
  if (assigned.length) {
    if (!requested.length) return assigned;
    return requested.filter((id) => assigned.includes(id));
  }
  return requested;
}

async function enrichFulfillments(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const branchIds = [
    ...new Set(
      list
        .map((r) => parseInt(r.branch_id ?? r.branchId, 10))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  const branches =
    branchIds.length && db.Branch
      ? await db.Branch.findAll({ where: { id: branchIds } })
      : [];
  const branchName = new Map(
    branches.map((b) => [b.id, b.branch_name || `Branch ${b.id}`]),
  );

  return list.map((r) => {
    const plain = r.toJSON ? r.toJSON() : r;
    const lines = plain.lines || [];
    const qtyTotal = lines.reduce((s, l) => s + Number(l.qty || 0), 0);
    const qtyCollected = lines.reduce(
      (s, l) => s + Number(l.qty_collected || 0),
      0,
    );
    return {
      ...plain,
      branch_name: branchName.get(plain.branch_id) || `Branch ${plain.branch_id}`,
      qty_total: qtyTotal,
      qty_collected: qtyCollected,
      line_count: lines.length,
    };
  });
}

function sameActorId(a, b) {
  const left = String(a ?? "").trim();
  const right = String(b ?? "").trim();
  if (!left || !right) return false;
  return left === right;
}

function separatorIdsFromHistory(history) {
  const ids = new Set();
  let sawGoodsIssuePrint = false;
  for (const entry of normalizeHistory(history)) {
    if (entry?.separated_by) {
      ids.add(String(entry.separated_by).trim());
    }
    const by = String(entry?.by || "").trim();
    const status = String(entry?.status || "");
    const note = String(entry?.note || "").toLowerCase();
    if (status === "final_invoice" && note.includes("separat") && by) {
      ids.add(by);
    }
    if (
      status === "warehouse_picking" &&
      by &&
      (note.includes("separat") ||
        note.includes("invoice cop") ||
        note.includes("goods issue"))
    ) {
      ids.add(by);
    }
    if (entry?.print_document === "goods_issue" && by && !sawGoodsIssuePrint) {
      ids.add(by);
      sawGoodsIssuePrint = true;
    }
  }
  return [...ids].filter(Boolean);
}

const SEPARATOR_CANNOT_COLLECT_MESSAGE =
  "You printed this invoice at Invoice Separation. Another warehouse staff must collect it.";

function collectorBlockedBySeparator(history, userId) {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  return separatorIdsFromHistory(history).some((id) => sameActorId(id, uid));
}

function withCollectorDuty(pack, workflow, userId, canCollect = true) {
  const history = workflow?.history;
  const separatorBlocked = collectorBlockedBySeparator(history, userId);
  const blocked = separatorBlocked || !canCollect;
  return {
    ...pack,
    separated_by: separatorIdsFromHistory(history)[0] || null,
    collector_blocked: blocked,
    collector_block_reason: blocked
      ? separatorBlocked
        ? SEPARATOR_CANNOT_COLLECT_MESSAGE
        : "Warehouse goods must be collected by warehouse staff assigned to that store."
      : null,
  };
}

async function maybeAdvanceAfterAllCollected({
  facilityId,
  saleCode,
  updatedBy,
  transaction,
}) {
  const packs = await db.SaleFulfillment.findAll({
    where: { facility_id: facilityId, sale_code: saleCode },
    transaction,
  });
  if (!packs.length) return null;
  const allCollected = packs.every((p) => p.status === "collected");
  if (!allCollected) return null;

  const row = await db.SaleWorkflow.findOne({
    where: { facility_id: facilityId, sale_code: saleCode },
    transaction,
  });
  if (!row) return null;
  if (row.status === "completed") return row;

  // After warehouse collection, sale is done (collection receipt covers dual sign).
  const warehousePipeline = [
    "warehouse_picking",
    "dual_signature",
    "goods_released",
  ];
  if (!warehousePipeline.includes(row.status)) return row;

  if (row.status === "warehouse_picking") {
    row.history = pushHistory(
      row.history,
      "dual_signature",
      updatedBy,
      "All warehouse packs collected",
    );
    row.history = pushHistory(
      row.history,
      "goods_released",
      updatedBy,
      "Goods released to customer",
    );
  } else if (row.status === "dual_signature") {
    row.history = pushHistory(
      row.history,
      "goods_released",
      updatedBy,
      "Goods released to customer",
    );
  }

  row.status = "completed";
  row.history = pushHistory(
    row.history,
    "completed",
    updatedBy,
    "Sale completed after warehouse collection",
  );
  row.updated_by = updatedBy || row.updated_by;
  await persistLockedWorkflow(row, transaction);
  return row;
}

/**
 * Create workflow after invoice/sale is posted.
 * Discounted sales → awaiting discount approval (before cashier/credit).
 * Paid sales → awaiting cashier confirm; credit → awaiting credit approval.
 */
async function createSaleWorkflowRecord(
  {
    facilityId,
    saleCode,
    customerNo,
    customerName,
    paymentType,
    amount,
    branchId,
    createdBy,
    holdOvernight = false,
    discountAmount = 0,
    assignedCashierId = null,
    assignedCashierName = null,
    paymentModes = [],
    pendingSaleLedger = null,
  },
  transaction,
) {
  if (!db.SaleWorkflow || !facilityId || !saleCode) return null;

  const modes = parseModeList(paymentModes);
  let resolvedPaymentType = paymentType;
  const creditAfterDeposit =
    isDepositPaymentType(resolvedPaymentType) && modes.includes("credit");
  const collectAfterDeposit =
    isDepositPaymentType(resolvedPaymentType) &&
    (modes.includes("cash") ||
      modes.includes("transfer") ||
      modes.includes("card"));
  const isPaid =
    resolvedPaymentType !== "credit" &&
    resolvedPaymentType !== "warehouse" &&
    !isDepositPaymentType(resolvedPaymentType);
  const hasDiscount = toMoney(discountAmount) > 0;
  const depositFullyApplied =
    isDepositPaymentType(resolvedPaymentType) && Number(amount) <= 0;
  const cashierId =
    assignedCashierId != null && String(assignedCashierId).trim()
      ? String(assignedCashierId).trim()
      : null;
  const cashierName =
    assignedCashierName != null && String(assignedCashierName).trim()
      ? String(assignedCashierName).trim()
      : null;

  let availableDeposit = 0;
  if (isDepositPaymentType(resolvedPaymentType) && customerNo) {
    try {
      const bals = await getCustomerLedgerBalances(facilityId, customerNo);
      availableDeposit = Number(bals?.deposit) || 0;
    } catch (_) {
      availableDeposit = 0;
    }
  }

  // Discounted invoices must be approved on Collection Reconciliation before cashier / credit path
  let initialStatus;
  let statusNote;
  if (hasDiscount && !isDepositPaymentType(resolvedPaymentType)) {
    initialStatus = "awaiting_discount_approval";
    statusNote = "Awaiting discount approval before collection";
  } else if (isDepositPaymentType(resolvedPaymentType)) {
    const applyLabel =
      resolvedPaymentType === "apply_credit" ||
      resolvedPaymentType === "apply credit"
        ? "Apply Credit"
        : "Apply Deposit";
    if (depositFullyApplied || Number(amount) === 0) {
      initialStatus = "invoice_separation";
      statusNote = `${applyLabel} applied — ready for separation`;
    } else {
      // Always queue on Apply Deposit / Apply Credit when that mode was selected —
      // even if available balance is ₦0. Verification Points shows the invoice;
      // Apply is blocked until there is a balance.
      initialStatus = "awaiting_payment";
      statusNote =
        availableDeposit <= 0.05
          ? `Awaiting ${applyLabel} — no balance available; Apply is blocked until a balance exists`
          : creditAfterDeposit
            ? `Awaiting ${applyLabel} — apply customer balance, remainder goes to Credit approval`
            : collectAfterDeposit
              ? `Awaiting ${applyLabel} — apply customer balance, then collect cash/transfer/card`
              : `Awaiting ${applyLabel} — apply customer balance before separation or credit approval`;
    }
  } else if (isPaid) {
    initialStatus = "awaiting_cashier_confirm";
    statusNote =
      paymentType === "credit_split"
        ? "Awaiting cash + transfer collection (credit remainder)"
        : cashierName
          ? `Awaiting cashier payment confirmation (${cashierName})`
          : "Awaiting cashier payment confirmation";
  } else if (paymentType === "warehouse") {
    initialStatus = "invoice_separation";
    statusNote = "Warehouse invoice treatment — ready for separation";
  } else {
    initialStatus = "awaiting_credit_approval";
    statusNote = "Awaiting credit approval";
  }

  let history = [];
  const historyExtra = {
    ...(modes.length ? { payment_modes: modes } : {}),
    ...(creditAfterDeposit ? { credit_after_deposit: true } : {}),
    ...(collectAfterDeposit ? { collect_after_deposit: true } : {}),
  };
  history = pushHistory(history, "sales_order", createdBy, "Order created");
  history = pushHistory(history, "invoice_generated", createdBy, "Invoice generated");
  history = pushHistory(history, "submitted", createdBy, "Submitted for processing");
  history = pushHistory(
    history,
    initialStatus,
    createdBy,
    statusNote,
    Object.keys(historyExtra).length ? historyExtra : null,
  );
  history = queuePendingSaleLedger(history, pendingSaleLedger, createdBy);
  if (cashierId && isPaid) {
    history = pushHistory(
      history,
      initialStatus,
      createdBy,
      `Assigned cashier user id ${cashierId}${cashierName ? ` (${cashierName})` : ""}`,
    );
  }

  const [row, created] = await db.SaleWorkflow.findOrCreate({
    where: { facility_id: facilityId, sale_code: saleCode },
    defaults: {
      facility_id: facilityId,
      sale_code: saleCode,
      customer_no: customerNo || null,
      customer_name: customerName || null,
      payment_type: resolvedPaymentType,
      status: initialStatus,
      amount: amount != null ? Number(amount) : null,
      branch_id: branchId || null,
      assigned_cashier_id: isPaid ? cashierId : null,
      assigned_cashier_name: isPaid ? cashierName : null,
      hold_overnight: Boolean(holdOvernight),
      history,
      created_by: createdBy || null,
      updated_by: createdBy || null,
    },
    transaction,
  });

  // Existing row may have skipped discount approval (created before discount was posted).
  if (
    !created &&
    hasDiscount &&
    !isDepositPaymentType(resolvedPaymentType) &&
    [
      "awaiting_credit_approval",
      "awaiting_cashier_confirm",
      "awaiting_payment",
    ].includes(row.status)
  ) {
    row.status = "awaiting_discount_approval";
    row.history = pushHistory(
      row.history,
      "awaiting_discount_approval",
      createdBy,
      "Awaiting discount approval before collection",
    );
    row.updated_by = createdBy || row.updated_by;
    await persistLockedWorkflow(row, transaction);
  }

  if (
    !created &&
    Array.isArray(pendingSaleLedger) &&
    pendingSaleLedger.length &&
    pendingSaleLedgerIndex(row.history) < 0
  ) {
    row.history = queuePendingSaleLedger(
      row.history,
      pendingSaleLedger,
      createdBy,
    );
    row.updated_by = createdBy || row.updated_by;
    await persistLockedWorkflow(row, transaction);
  }

  // Packs for warehouse treatment / separation; credit packs created after approval
  if (initialStatus === "invoice_separation") {
    await flushPendingSaleLedger(row, transaction);
    if (typeof row.changed === "function" && row.changed("history")) {
      await persistLockedWorkflow(row, transaction);
    }
    await ensureSaleFulfillments(
      { facilityId, saleCode, createdBy },
      transaction,
    );
  }

  return row;
}

exports.SALE_WORKFLOW_STAGES = SALE_WORKFLOW_STAGES;
exports.createSaleWorkflowRecord = createSaleWorkflowRecord;
exports.flushPendingSaleLedger = flushPendingSaleLedger;
exports.depositSkippedBeforeLedger = depositSkippedBeforeLedger;
exports.normalizePaymentType = normalizePaymentType;
exports.paymentModesFromHistory = paymentModesFromHistory;
exports.getSplitCollectionProgress = getSplitCollectionProgress;
exports.getCreditRemainderFromHistory = getCreditRemainderFromHistory;
exports.normalizeHistory = normalizeHistory;

exports.getWorkflowStages = async (_req, res) => {
  return res.json({
    success: true,
    results: SALE_WORKFLOW_STAGES,
  });
};

const VERIFICATION_EDIT_STATUSES = [
  "submitted",
  "awaiting_payment",
  "awaiting_cashier_confirm",
  "awaiting_discount_approval",
  "awaiting_credit_approval",
  "awaiting_payment_mode_approval",
  "awaiting_payment_method",
];

const REVERSED_WORKFLOW_STATUSES = ["cancelled", "reversed"];

/**
 * Invoices currently on Verification Points (unpaid) for today.
 * Used by Edit Invoice so the picker matches the VP queue — today's
 * invoices still in store, not paid, warehouse, or voided sales.
 */
exports.listVerificationInvoices = async (req, res) => {
  try {
    const facilityId = String(req.query.facilityId || "").trim();
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const dateParam = String(req.query.date || "").trim();
    const todayYmd = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? dateParam
      : moment().format("YYYY-MM-DD");
    const rows = await db.SaleWorkflow.findAll({
      where: {
        facility_id: facilityId,
        status: { [Op.in]: VERIFICATION_EDIT_STATUSES },
        ...activeOnDayWhere(todayYmd),
      },
      order: [
        ["created_at", "DESC"],
        ["updated_at", "DESC"],
      ],
      limit: 500,
    });

    const results = [];
    for (const r of rows) {
      const plain = r.toJSON ? r.toJSON() : r;
      const status = String(plain.status || "").toLowerCase().trim();
      if (!VERIFICATION_EDIT_STATUSES.includes(status)) continue;
      if (REVERSED_WORKFLOW_STATUSES.includes(status)) continue;
      const history = normalizeHistory(plain.history);
      const latest = history.length ? history[history.length - 1] : null;
      const latestStatus = String(latest?.status || "").toLowerCase();
      if (REVERSED_WORKFLOW_STATUSES.includes(latestStatus)) continue;
      results.push({
        sale_code: plain.sale_code,
        customer_no: plain.customer_no,
        customer_name: plain.customer_name,
        payment_type: plain.payment_type,
        status: plain.status,
        amount: Number(plain.amount) || 0,
        date: plain.created_at || plain.createdAt || null,
        created_at: plain.created_at || plain.createdAt || null,
        updated_at: plain.updated_at || plain.updatedAt || null,
      });
    }

    return res.json({ success: true, results });
  } catch (err) {
    console.error("listVerificationInvoices:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to load verification invoices",
    });
  }
};

exports.listSaleWorkflows = async (req, res) => {
  try {
    const { facilityId, status, paymentType } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const where = { facility_id: facilityId };
    if (status) {
      if (String(status).includes(",")) {
        where.status = {
          [Op.in]: String(status)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
      } else {
        where.status = status;
      }
    }
    if (paymentType) {
      const types = String(paymentType)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (types.length > 1) {
        where.payment_type = { [Op.in]: types };
      } else if (types.length === 1) {
        where.payment_type = types[0];
      }
    }
    const historyDate = String(req.query.historyDate || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(historyDate)) {
      where.updated_at = {
        [Op.between]: [
          new Date(`${historyDate}T00:00:00.000`),
          new Date(`${historyDate}T23:59:59.999`),
        ],
      };
    }

    if (String(req.query.countOnly || "") === "1") {
      const count = await db.SaleWorkflow.count({ where });
      return res.json({ success: true, count, results: [] });
    }

    const limit = Math.min(
      500,
      Math.max(1, parseInt(req.query.limit, 10) || 200),
    );

    const rows = await db.SaleWorkflow.findAll({
      where,
      order: [["updated_at", "DESC"]],
      limit,
    });

    const results = rows.map((r) => {
      const plain = r.toJSON();
      const history = normalizeHistory(plain.history);
      const next = nextStageFor(plain.status, plain.payment_type);
      const path = stagesForPaymentType(plain.payment_type);
      const meta = stageMeta(plain.status);
      const split_progress = buildSplitProgressForRow({ ...plain, history });
      const collected = Number(split_progress?.collected_total) || 0;
      const remaining = Number(
        Math.max(0, (Number(plain.amount) || 0) - collected).toFixed(2),
      );
      return {
        ...plain,
        history,
        pending_payment_mode: getPendingPaymentMode(history),
        payment_modes: paymentModesFromHistory(history),
        split_progress,
        remaining,
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "slate",
        next_status: next,
        next_status_label: stageMeta(next)?.label || null,
        stage_path: path,
      };
    });

    return res.json({ success: true, results, count: results.length });
  } catch (err) {
    console.error("listSaleWorkflows:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to list workflows",
    });
  }
};

exports.getSaleWorkflow = async (req, res) => {
  try {
    const { facilityId, saleCode } = req.query;
    if (!facilityId || !saleCode) {
      return res.status(400).json({
        success: false,
        message: "facilityId and saleCode are required",
      });
    }
    const code = normalizeSaleCode(saleCode);
    const candidates = [code];
    if (/^\d+$/.test(code)) candidates.push(`INV-${code}`);
    const matches = await db.SaleWorkflow.findAll({
      where: {
        facility_id: facilityId,
        sale_code: { [Op.in]: candidates },
      },
      limit: 5,
    });
    let row =
      matches.find((item) => saleCodesMatch(item.sale_code, code)) ||
      matches[0] ||
      null;
    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Workflow not found",
      });
    }
    row = await releaseWarehouseIfGoodsIssuePrinted(
      row,
      req.query.userId || req.user?.id,
    );
    const plain = row.toJSON();
    const history = normalizeHistory(plain.history);
    const next = nextStageFor(plain.status, plain.payment_type);
    const meta = stageMeta(plain.status);
    const processed = alreadyProcessedCollection({ ...plain, history });
    const status = String(plain.status || "").toLowerCase();
    const collectable =
      !processed &&
      (status === "awaiting_cashier_confirm" || status === "awaiting_payment");
    return res.json({
      success: true,
      already_processed: Boolean(processed),
      collectable,
      message: processed?.message || undefined,
      results: {
        ...plain,
        history,
        pending_payment_mode: getPendingPaymentMode(history),
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "slate",
        next_status: next,
        next_status_label: stageMeta(next)?.label || null,
        stage_path: stagesForPaymentType(plain.payment_type),
        split_progress: buildSplitProgressForRow({ ...plain, history }),
        already_processed: Boolean(processed),
        collectable,
        processed_by: processed?.processed_by || null,
        processed_message: processed?.message || null,
      },
    });
  } catch (err) {
    console.error("getSaleWorkflow:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

exports.advanceSaleWorkflow = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      saleCode,
      action, // 'advance' | 'hold_overnight' | 'set_status'
      status: forcedStatus,
      note,
      updated_by,
    } = req.body;

    if (!facilityId || !saleCode) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "facilityId and saleCode are required",
      });
    }

    const row = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: saleCode },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Workflow not found",
      });
    }

    const missingInvoice = await missingSalesInvoiceMessage(
      facilityId,
      row.sale_code,
      row.amount,
      transaction,
    );
    if (missingInvoice) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: missingInvoice,
      });
    }

    const startedAsDiscountApproval =
      row.status === "awaiting_discount_approval";

    const actionNorm = String(action || "advance").toLowerCase();
    if (actionNorm !== "set_status" && actionNorm !== "hold_overnight") {
      const processed = alreadyProcessedCollection(row);
      if (processed) {
        await transaction.rollback();
        return res.status(409).json(alreadyProcessedHttpBody(processed));
      }
    }

    if (action === "send_remainder_to_credit") {
      const pt = String(row.payment_type || "")
        .toLowerCase()
        .trim();
      if (
        !isDepositPaymentType(pt) ||
        !["awaiting_payment", "awaiting_cashier_confirm"].includes(
          String(row.status || ""),
        )
      ) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "Invoice is not waiting for a deposit application",
        });
      }
      row.payment_type = "credit";
      row.status = "awaiting_credit_approval";
      row.history = pushHistory(
        row.history,
        "awaiting_credit_approval",
        updated_by,
        note ||
          "Remainder sent to Credit approval (Apply Deposit skipped or none available)",
        { credit_after_deposit: true },
      );
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      fireSaleWorkflowMail(row, updated_by);
      return res.json({
        success: true,
        message: "Remainder sent to Credit approval",
        results: row,
      });
    }

    if (action === "send_remainder_to_collection") {
      const pt = String(row.payment_type || "")
        .toLowerCase()
        .trim();
      if (
        !isDepositPaymentType(pt) ||
        !["awaiting_payment", "awaiting_cashier_confirm"].includes(
          String(row.status || ""),
        )
      ) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "Invoice is not waiting for a deposit application",
        });
      }
      const modes = paymentModesFromHistory(row.history);
      const nextType = remainderTypeAfterDeposit(modes);
      if (nextType === "credit") {
        row.payment_type = "credit";
        row.status = "awaiting_credit_approval";
        row.history = pushHistory(
          row.history,
          "awaiting_credit_approval",
          updated_by,
          note || "No deposit applied — remainder sent to Credit approval",
          { payment_modes: modes },
        );
      } else {
        row.payment_type = nextType;
        row.status = "awaiting_cashier_confirm";
        row.history = pushHistory(
          row.history,
          "awaiting_cashier_confirm",
          updated_by,
          note || `No deposit applied — remainder to collect as ${nextType}`,
          { payment_modes: modes },
        );
      }
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      fireSaleWorkflowMail(row, updated_by);
      return res.json({
        success: true,
        message:
          nextType === "credit"
            ? "Remainder sent to Credit approval"
            : `Remainder ready to collect as ${nextType}`,
        results: row,
      });
    }

    if (action === "hold_overnight") {
      row.hold_overnight = true;
      row.history = pushHistory(
        row.history,
        row.status,
        updated_by,
        note || "Held — not paid before closing hours",
      );
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      return res.json({
        success: true,
        message: "Marked as held overnight",
        results: row,
      });
    }

    let advanceNote = note;
    let next =
      action === "set_status" && forcedStatus
        ? forcedStatus
        : nextStageFor(row.status, row.payment_type);

    const isCredit =
      String(row.payment_type || "")
        .toLowerCase()
        .trim() === "credit";

    // Approve / reject payment mode switch (Verification Points).
    // Paid sales stay on Invoice Separation, so approval must also run
    // when a pending_payment_mode exists on those statuses.
    const pendingModeSwitch = getPendingPaymentMode(row.history);
    const isModeReject = action === "reject_payment_mode";
    const isModeApprove =
      action === "approve_payment_mode" ||
      (row.status === "awaiting_payment_mode_approval" &&
        (!action || action === "advance"));
    if (isModeApprove || isModeReject) {
      const pending = pendingModeSwitch;
      if (!pending?.to) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "No pending payment mode change to approve",
        });
      }

      if (action === "reject_payment_mode") {
        const restore = pending.previous_status || "awaiting_cashier_confirm";
        row.history = pushHistory(
          row.history,
          restore,
          updated_by,
          note ||
            `Payment mode switch to ${pending.to} rejected — restored ${restore}`,
          { pending_payment_mode_resolved: true, rejected: true },
        );
        row.status = restore;
        row.updated_by = updated_by || row.updated_by;
        await persistLockedWorkflow(row, transaction);
        await transaction.commit();
        fireSaleWorkflowMail(row, updated_by);
        return res.json({
          success: true,
          message: "Payment mode switch rejected",
          results: row,
        });
      }

      const applied = await applyPaymentTypeToWorkflow(
        row,
        {
          facilityId,
          paymentType: normalizeSpecialPaymentType(pending.to),
          updated_by,
          note:
            advanceNote ||
            `Payment mode switch approved: ${pending.from || "—"} → ${pending.to}`,
          paymentModes: parseModeList(pending.payment_modes),
        },
        transaction,
      );
      if (applied.skipped) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: applied.reason || "Cannot apply payment mode switch",
        });
      }
      row.history = pushHistory(
        row.history,
        row.status,
        updated_by,
        advanceNote || "Payment mode switch approved",
        { pending_payment_mode_resolved: true, approved: true },
      );
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      fireSaleWorkflowMail(row, updated_by);
      return res.json({
        success: true,
        message: `Payment mode switched to ${row.payment_type}`,
        results: row,
      });
    }

    // Apply Deposit must be posted before separation or credit approval.
    // nextStageFor(awaiting_payment, deposit) is invoice_separation, so a
    // Credit-tab "advance" (note "Credit approved") would skip the deposit,
    // skip the credit-limit check, and leave the sale ledger unposted.
    const depositNotApplied =
      isDepositPaymentType(row.payment_type) &&
      String(row.status || "") === "awaiting_payment" &&
      !historyHasDepositApplied(row.history);
    if (
      depositNotApplied &&
      (!action || action === "advance" || action === "set_status")
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Apply the customer deposit on Verification Points first. Credit approval is only for the leftover after that deposit is applied.",
      });
    }

    // Credit invoices cannot skip approval and jump to Separation / Warehouse
    if (
      isCredit &&
      row.status === "awaiting_credit_approval" &&
      action === "set_status" &&
      forcedStatus &&
      [
        "invoice_separation",
        "final_invoice",
        "warehouse_picking",
        "dual_signature",
        "goods_released",
        "completed",
        "payment_confirmed",
      ].includes(forcedStatus)
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Credit approval is required before this invoice can proceed to Separation",
      });
    }

    // Credit approval → land on separation (same as cashier confirm → separation)
    if (
      (!action || action === "advance") &&
      row.status === "awaiting_credit_approval" &&
      next === "credit_approved"
    ) {
      const limitErr = await assertCreditLimitMessage(
        facilityId,
        row.customer_no,
        {
          extraAmount: Number(row.amount) || 0,
          excludeInvoiceRef: row.sale_code,
        },
      );
      if (limitErr) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: limitErr,
        });
      }
      await flushPendingSaleLedger(row, transaction);
      row.history = pushHistory(
        row.history,
        "credit_approved",
        updated_by,
        advanceNote || "Credit approved",
      );
      next = "invoice_separation";
      advanceNote =
        "Credit approved — sent to Invoice Separation (approval required before separation)";
    }

    // Credit must never skip approval and jump to Separation / Warehouse
    if (
      isCredit &&
      (!action || action === "advance" || action === "set_status") &&
      [
        "invoice_separation",
        "final_invoice",
        "warehouse_picking",
        "dual_signature",
        "goods_released",
        "completed",
        "payment_confirmed",
      ].includes(next) &&
      row.status !== "awaiting_credit_approval" &&
      row.status !== "credit_approved" &&
      !normalizeHistory(row.history).some(
        (h) => String(h?.status || "") === "credit_approved",
      )
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Credit invoices must be approved on the Credit tab at Verification Points before Invoice Separation",
      });
    }

    // Discount approval → release to cashier (or credit approval for credit sales)
    if (
      row.status === "awaiting_discount_approval" &&
      (!action || action === "advance" || action === "approve_discount")
    ) {
      next = nextStageFor("awaiting_discount_approval", row.payment_type);
      advanceNote =
        next === "awaiting_credit_approval"
          ? advanceNote ||
            "Discount approved — awaiting credit approval"
          : advanceNote ||
            "Discount approved — ready for Verification Points";
    } else if (action === "approve_discount") {
      row.history = pushHistory(
        row.history,
        row.status,
        updated_by,
        advanceNote || "Discount approved",
      );
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      fireSaleWorkflowMail(row, updated_by, {
        eventLabel: "discount approved",
        remark: advanceNote || "Discount approved",
      });
      return res.json({
        success: true,
        message: "Discount approved",
        results: row,
      });
    }

    if (!next) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Workflow is already completed",
      });
    }

    const valid = SALE_WORKFLOW_STAGES.some((s) => s.id === next);
    if (!valid) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Invalid status: ${next}`,
      });
    }

    row.status = next;
    row.history = pushHistory(row.history, next, updated_by, advanceNote);
    row.updated_by = updated_by || row.updated_by;
    if (next === "payment_confirmed" || next === "credit_approved") {
      row.hold_overnight = false;
    }
    if (next === "invoice_separation" && row.payment_type === "credit") {
      row.hold_overnight = false;
    }
    await persistLockedWorkflow(row, transaction);

    let fulfillments = null;
    if (
      next === "invoice_separation" ||
      next === "final_invoice" ||
      next === "warehouse_picking"
    ) {
      fulfillments = await ensureSaleFulfillments(
        {
          facilityId,
          saleCode,
          createdBy: updated_by,
        },
        transaction,
      );
      if (next === "warehouse_picking" && fulfillments?.length) {
        for (const pack of fulfillments) {
          if (pack.status === "pending") {
            pack.status = "printed";
            pack.printed_at = pack.printed_at || new Date();
            pack.updated_by = updated_by || pack.updated_by;
            await pack.save({ transaction });
          }
        }
      }
    }

    await transaction.commit();

    fireSaleWorkflowMail(row, updated_by, {
      eventLabel: startedAsDiscountApproval ? "discount approved" : "posted",
      remark: startedAsDiscountApproval
        ? advanceNote || "Discount approved"
        : note || "",
    });

    return res.json({
      success: true,
      message: `Advanced to ${
        SALE_WORKFLOW_STAGES.find((s) => s.id === next)?.label || next
      }`,
      results: {
        ...row.toJSON(),
        status_color: stageMeta(row.status)?.color || "slate",
        next_status: nextStageFor(row.status, row.payment_type),
        fulfillments: fulfillments
          ? await enrichFulfillments(fulfillments)
          : undefined,
      },
    });
  } catch (err) {
    await transaction.rollback();
    console.error("advanceSaleWorkflow:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to advance workflow",
    });
  }
};

/**
 * Cheap pending-invoice fingerprint for Verification Points live sync.
 * Other cashiers poll this; when the queue changes they refresh the dashboard.
 */
exports.getCashierQueueSnapshot = async (req, res) => {
  try {
    const { facilityId, branchId, userId, role } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const where = {
      facility_id: facilityId,
      status: [
        "awaiting_cashier_confirm",
        "awaiting_payment",
        "awaiting_credit_approval",
        "awaiting_discount_approval",
        "awaiting_payment_mode_approval",
        "awaiting_payment_method",
      ],
    };
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid) && bid > 0) where.branch_id = bid;
    }
    const roleNorm = String(role || "").toLowerCase().trim();
    const isCashierRole =
      roleNorm === "cashier" ||
      roleNorm === "casher" ||
      roleNorm.includes("cashier") ||
      roleNorm.includes("casher");
    const cashierUserId =
      userId != null && String(userId).trim() ? String(userId).trim() : "";
    if (isCashierRole && cashierUserId) {
      where[Op.or] = [
        { assigned_cashier_id: cashierUserId },
        { assigned_cashier_id: null },
        { assigned_cashier_id: "" },
      ];
    }

    const rows = await db.SaleWorkflow.findAll({
      attributes: ["sale_code", "status", "updated_at"],
      where,
      raw: true,
      limit: 200,
    });

    const paidModeWhere = {
      facility_id: facilityId,
      status: [...SEPARATION_QUEUE_STATUSES],
      [Op.and]: [
        db.sequelize.where(
          db.sequelize.cast(db.sequelize.col("history"), "CHAR"),
          { [Op.like]: "%pending_payment_mode%" },
        ),
      ],
    };
    if (where.branch_id) paidModeWhere.branch_id = where.branch_id;
    const paidModeRows = await db.SaleWorkflow.findAll({
      attributes: ["sale_code", "status", "updated_at", "history"],
      where: paidModeWhere,
      raw: true,
      limit: 100,
    });
    const paidModePending = (paidModeRows || []).filter((r) =>
      getPendingPaymentMode(r.history),
    );

    const items = [...(rows || []), ...paidModePending]
      .map((r) => ({
        sale_code: normalizeSaleCode(r.sale_code),
        status: String(r.status || ""),
        updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : "",
      }))
      .filter((r) => r.sale_code)
      .sort((a, b) => a.sale_code.localeCompare(b.sale_code));

    const codes = items.map((r) => r.sale_code);
    const stamp = items
      .map((r) => `${r.sale_code}:${r.status}:${r.updated_at}`)
      .join("|");

    return res.json({
      success: true,
      results: {
        codes,
        stamp,
        count: codes.length,
      },
    });
  } catch (err) {
    console.error("getCashierQueueSnapshot:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to load queue snapshot",
    });
  }
};

/**
 * Line-item till report for Verification Points (Collected / Imprest / Pay Bill).
 */
exports.getTillReport = async (req, res) => {
  try {
    const { facilityId, fromDate, toDate, tillMode, userId, role } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }

    const modeRaw = String(tillMode || "cash").toLowerCase().trim();
    const mode =
      modeRaw === "card" || modeRaw === "transfer" ? modeRaw : "cash";
    const todayYmd = moment().format("YYYY-MM-DD");
    const parseYmd = (v) => {
      const s = String(v || "").trim();
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    };
    let histFrom = parseYmd(fromDate) || todayYmd;
    let histTo = parseYmd(toDate) || histFrom;
    if (histFrom > histTo) {
      const tmp = histFrom;
      histFrom = histTo;
      histTo = tmp;
    }

    const roleNorm = String(role || "").toLowerCase().trim();
    const isCashierRole =
      roleNorm === "cashier" ||
      roleNorm === "casher" ||
      roleNorm.includes("cashier") ||
      roleNorm.includes("casher");
    const cashierUserId =
      isCashierRole && userId != null && String(userId).trim()
        ? String(userId).trim()
        : "";

    const replacements = {
      facilityId,
      histFrom,
      histTo,
      histFromStart: sqlDayStart(histFrom),
      histToEnd: sqlDayEndExclusive(histTo),
    };
    let collectorClause = "";
    if (cashierUserId) {
      replacements.cashierUserId = cashierUserId;
      collectorClause = "AND ce.created_by = :cashierUserId";
    }

    const [collectedRows, posAccounts, reclassMap] = await Promise.all([
      db.sequelize.query(
        `SELECT
           ce.entry_id,
           ce.receiptNo,
           ce.link_id,
           ce.customerNo,
           COALESCE(c.fullname, ce.customerNo) AS customer_name,
           ce.mode_of_payment,
           ce.bank_account_id,
           ce.cost,
           ce.description,
           ce.created_at,
           ce.created_by
         FROM customer_entries ce
         LEFT JOIN customers c
           ON c.customerNo = ce.customerNo
          AND c.facilityId = ce.facilityId
         WHERE ce.facilityId = :facilityId
           AND ce.type = 'deposit'
           AND ce.cost > 0
           AND ce.created_at >= :histFromStart
           AND ce.created_at < :histToEnd
           AND (
             ce.description LIKE 'Sale payment%'
             OR ce.link_id LIKE 'INV-%'
             OR ce.receiptNo LIKE 'INV-%'
             OR ce.receiptNo LIKE 'AD-%'
             OR ce.description LIKE '%advance%'
             OR ce.description LIKE '%Advance%'
             OR ce.description LIKE '%Verification Points advance%'
             OR ce.description LIKE '%Collection Points advance%'
           )
           ${collectorClause}
         ORDER BY ce.created_at DESC`,
        {
          replacements,
          type: db.Sequelize.QueryTypes.SELECT,
        },
      ),
      loadPosTillAccounts(facilityId),
      loadCashToPosReclass({
        facilityId,
        fromDate: histFrom,
        toDate: histTo,
      }),
    ]);

    const collectedLines = [];
    for (const row of collectedRows || []) {
      const sides = collectionSideAmounts(row, posAccounts.ids, reclassMap);
      const amount = tillMoney(sides[mode]);
      if (amount <= 0) continue;
      collectedLines.push({
        id: row.entry_id,
        sale_code: row.link_id || row.receiptNo || "",
        party: row.customer_name || row.customerNo || "",
        description:
          mode === "card" && sides.reclassed > 0
            ? `${row.description || ""} (moved to POS)`.trim()
            : row.description || "",
        amount,
        transaction_date: row.created_at,
        user_id: row.created_by || null,
        till_mode: mode,
      });
    }

    const spend = await loadTillSpend({
      facilityId,
      fromDate: histFrom,
      toDate: histTo,
      cashierUserId: cashierUserId || null,
    });
    const imprestLines = (spend.imprest?.lines || []).filter(
      (l) => l.till_mode === mode,
    );
    const payBillLines = (spend.payBills?.lines || []).filter(
      (l) => l.till_mode === mode,
    );
    const cashTransferLines =
      mode === "cash" ? spend.cashTransfers?.lines || [] : [];
    const userTillOutLines =
      mode === "cash" ? spend.userTillTransfers?.out?.lines || [] : [];
    const userTillInLines =
      mode === "cash" ? spend.userTillTransfers?.in?.lines || [] : [];

    const nameIds = new Set();
    for (const line of [
      ...collectedLines,
      ...imprestLines,
      ...payBillLines,
      ...cashTransferLines,
      ...userTillOutLines,
      ...userTillInLines,
    ]) {
      if (line.user_id) nameIds.add(String(line.user_id));
    }
    const nameById = {};
    if (nameIds.size && db.users) {
      try {
        const users = await db.users.findAll({
          where: { id: [...nameIds] },
          attributes: ["id", "firstname", "lastname", "username"],
        });
        users.forEach((u) => {
          nameById[String(u.id)] =
            [u.firstname, u.lastname].filter(Boolean).join(" ").trim() ||
            u.username ||
            String(u.id);
        });
      } catch (_) {
        /* ignore */
      }
    }

    const withNames = (lines) =>
      (lines || []).map((l) => ({
        ...l,
        by_name: l.user_id ? nameById[String(l.user_id)] || "" : "",
      }));

    const collectedTotal = tillMoney(
      collectedLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const imprestTotal = tillMoney(
      imprestLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const payBillTotal = tillMoney(
      payBillLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const cashTransferTotal = tillMoney(
      cashTransferLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const userTillOutTotal = tillMoney(
      userTillOutLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const userTillInTotal = tillMoney(
      userTillInLines.reduce((s, l) => s + (Number(l.amount) || 0), 0),
    );
    const handed = await loadHandedToSafe({
      facilityId,
      fromDate: histFrom,
      toDate: histTo,
      cashierUserId: cashierUserId || null,
    });
    const handedTotal = tillMoney(handed[mode] || 0);

    return res.json({
      success: true,
      results: {
        till_mode: mode,
        from_date: histFrom,
        to_date: histTo,
        collected: {
          total: collectedTotal,
          lines: withNames(collectedLines),
        },
        imprest: {
          total: imprestTotal,
          lines: withNames(imprestLines),
        },
        pay_bills: {
          total: payBillTotal,
          lines: withNames(payBillLines),
        },
        cash_transfers_out: {
          total: cashTransferTotal,
          lines: withNames(cashTransferLines),
        },
        user_till_transfers_in: {
          total: userTillInTotal,
          lines: withNames(userTillInLines),
        },
        user_till_transfers_out: {
          total: userTillOutTotal,
          lines: withNames(userTillOutLines),
        },
        handed_to_safe: handedTotal,
        retire: retireAfterHandIn(
          collectedTotal + userTillInTotal,
          imprestTotal + payBillTotal + cashTransferTotal + userTillOutTotal,
          handedTotal,
        ),
      },
    });
  } catch (err) {
    console.error("getTillReport:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to load till report",
    });
  }
};

/**
 * Cashier Point: pending invoices + today's collected cash/transfer totals.
 */
exports.getCashierDashboard = async (req, res) => {
  try {
    const {
      facilityId,
      cashierType,
      branchId,
      userId,
      role,
      historyFrom,
      historyTo,
      fromDate,
      toDate,
    } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const todayYmd = moment().format("YYYY-MM-DD");
    const parseYmd = (v) => {
      const s = String(v || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
      return s;
    };
    let histFrom =
      parseYmd(historyFrom) || parseYmd(fromDate) || todayYmd;
    let histTo = parseYmd(historyTo) || parseYmd(toDate) || histFrom;
    if (histFrom > histTo) {
      const tmp = histFrom;
      histFrom = histTo;
      histTo = tmp;
    }

    const withActiveToday = (clause) => withActiveOnDay(clause, todayYmd);

    const where = {
      facility_id: facilityId,
      status: ["awaiting_cashier_confirm", "awaiting_payment"],
    };
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid) && bid > 0) where.branch_id = bid;
    }

    // Cashiers see invoices assigned to them, or unassigned (open pool)
    const roleNorm = String(role || "")
      .toLowerCase()
      .trim();
    const isCashierRole =
      roleNorm === "cashier" ||
      roleNorm === "casher" ||
      roleNorm.includes("cashier") ||
      roleNorm.includes("casher");
    const cashierUserId =
      userId != null && String(userId).trim() ? String(userId).trim() : "";
    if (isCashierRole && cashierUserId) {
      where[db.Sequelize.Op.or] = [
        { assigned_cashier_id: cashierUserId },
        { assigned_cashier_id: null },
        { assigned_cashier_id: "" },
      ];
    }

    const ct = String(cashierType || "").toLowerCase();
    if (ct === "cash") {
      where.payment_type = ["cash", "split", "credit_split"];
    } else if (ct === "transfer") {
      where.payment_type = ["transfer", "bank", "split", "credit_split"];
    } else if (ct === "card") {
      where.payment_type = ["card", "split", "credit_split"];
    } else if (ct === "credit") {
      // Credit tab is loaded separately below
      where.payment_type = ["__none__"];
    } else if (ct === "split") {
      where.payment_type = ["split", "credit_split"];
    } else if (ct === "deposit") {
      where.payment_type = ["__none__"];
    } else {
      where.payment_type = [
        "cash",
        "transfer",
        "bank",
        "card",
        "split",
        "credit_split",
      ];
    }

    const skipPending = ct === "credit";
    const skipCreditTab =
      ct === "cash" ||
      ct === "transfer" ||
      ct === "card" ||
      ct === "split" ||
      ct === "discount" ||
      ct === "mode" ||
      ct === "deposit" ||
      ct === "apply_credit";
    const skipDepositTab =
      ct === "cash" ||
      ct === "transfer" ||
      ct === "split" ||
      ct === "credit" ||
      ct === "discount" ||
      ct === "mode";
    const skipDiscountTab =
      ct === "cash" ||
      ct === "transfer" ||
      ct === "split" ||
      ct === "credit" ||
      ct === "mode" ||
      ct === "deposit";
    const skipModeTab =
      ct === "cash" ||
      ct === "transfer" ||
      ct === "split" ||
      ct === "credit" ||
      ct === "discount" ||
      ct === "deposit";

    const creditWhere = {
      facility_id: facilityId,
      status: "awaiting_credit_approval",
      payment_type: ["credit", "deposit", "apply_credit"],
    };
    const depositWhere = {
      facility_id: facilityId,
      status: ["awaiting_payment", "awaiting_cashier_confirm"],
      payment_type: ["deposit", "apply_deposit", "apply_credit"],
    };
    const discountWhere = {
      facility_id: facilityId,
      status: "awaiting_discount_approval",
    };
    const modeWhere = {
      facility_id: facilityId,
      status: "awaiting_payment_mode_approval",
    };
    const modePaidWhere = {
      facility_id: facilityId,
      status: [...SEPARATION_QUEUE_STATUSES],
    };
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid) && bid > 0) {
        creditWhere.branch_id = bid;
        depositWhere.branch_id = bid;
        discountWhere.branch_id = bid;
        modeWhere.branch_id = bid;
        modePaidWhere.branch_id = bid;
      }
    }

    const [
      pending,
      creditPending,
      skippedDeposit,
      depositPending,
      discountPending,
      modePending,
      modePaidCandidates,
    ] = await Promise.all([
      skipPending
        ? []
        : db.SaleWorkflow.findAll({
            where: withActiveToday(where),
            order: [["created_at", "DESC"]],
            limit: 200,
          }),
      skipCreditTab
        ? []
        : db.SaleWorkflow.findAll({
            where: withActiveToday(creditWhere),
            order: [["created_at", "DESC"]],
            limit: 200,
          }),
      skipDepositTab
        ? []
        : db.SaleWorkflow.findAll({
            where: withActiveToday({
              facility_id: facilityId,
              payment_type: ["deposit", "apply_deposit", "apply_credit"],
              status: [
                "invoice_separation",
                "credit_approved",
                "final_invoice",
                "payment_confirmed",
              ],
            }),
            limit: 50,
          }),
      skipDepositTab
        ? []
        : db.SaleWorkflow.findAll({
            where: withActiveToday(depositWhere),
            order: [["created_at", "DESC"]],
            limit: 200,
          }),
      skipDiscountTab
        ? []
        : db.SaleWorkflow.findAll({
            where: withActiveToday(discountWhere),
            order: [["created_at", "DESC"]],
            limit: 200,
          }),
      skipModeTab
        ? []
        : db.SaleWorkflow.findAll({
            where: modeWhere,
            order: [
              ["updated_at", "DESC"],
              ["created_at", "DESC"],
            ],
            limit: 200,
          }),
      skipModeTab
        ? []
        : db.SaleWorkflow.findAll({
            where: {
              ...modePaidWhere,
              [Op.and]: [
                db.sequelize.where(
                  db.sequelize.cast(db.sequelize.col("history"), "CHAR"),
                  { [Op.like]: "%pending_payment_mode%" },
                ),
              ],
            },
            order: [["updated_at", "DESC"]],
            limit: 100,
          }),
    ]);

    const pendingRows = pending.map((r) => {
      const plain = r.toJSON();
      const meta = stageMeta(plain.status);
      const history = normalizeHistory(plain.history);
      const split_progress = buildSplitProgressForRow({ ...plain, history });
      return {
        ...plain,
        history,
        payment_modes: paymentModesFromHistory(history),
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "amber",
        amount: Number(plain.amount) || 0,
        split_progress,
      };
    });
    for (const row of pendingRows) {
      if (String(row.payment_type || "").toLowerCase() === "credit_split") {
        row.credit_awaiting_collection = false;
      }
    }

    // Resolve collector display names for split progress (when only user id stored)
    const collectorIds = new Set();
    pendingRows.forEach((r) => {
      if (r.split_progress?.cash_by) collectorIds.add(String(r.split_progress.cash_by));
      if (r.split_progress?.transfer_by)
        collectorIds.add(String(r.split_progress.transfer_by));
    });

    // Credit sales awaiting approval (Verification Points → Credit tab)
    // Fresh Apply Deposit invoices use awaiting_payment — only deposit remainders land here
    const creditRows = [];
    for (const r of creditPending) {
      const plain = r.toJSON();
      const meta = stageMeta(plain.status);
      const split_progress = buildSplitProgressForRow(plain);
      creditRows.push({
        ...plain,
        history: normalizeHistory(plain.history),
        payment_modes: paymentModesFromHistory(normalizeHistory(plain.history)),
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "rose",
        amount: Number(plain.amount) || 0,
        split_progress,
      });
    }

    // Restore invoices that selected Apply Deposit / Apply Credit but were forced
    // onto Credit when the customer had ₦0 prepaid balance — they belong on the
    // matching Apply tab.
    const remainingCredit = [];
    const creditRestoreWrites = [];
    for (const row of creditRows) {
      const modes = Array.isArray(row.payment_modes)
        ? row.payment_modes
        : paymentModesFromHistory(row.history);
      // "modes" is the invoice's original payment method selection and keeps
      // "deposit" / "apply_credit" forever, even after the balance has been applied.
      // Only restore when the prepaid amount was NEVER applied (e.g. it was
      // force-routed to Credit at ₦0 balance). Otherwise this is a genuine Credit
      // remainder after a real application and must stay on the Credit tab.
      const hasPrepaidMode =
        modes.includes("deposit") || modes.includes("apply_credit");
      if (!hasPrepaidMode || historyHasDepositApplied(row.history)) {
        remainingCredit.push(row);
        continue;
      }
      const restoreType = modes.includes("apply_credit")
        ? "apply_credit"
        : "deposit";
      const applyLabel =
        restoreType === "apply_credit" ? "Apply Credit" : "Apply Deposit";
      const nextStatus = "awaiting_payment";
      const nextHistory = pushHistory(
        row.history,
        nextStatus,
        null,
        `Awaiting ${applyLabel} — no balance available; Apply is blocked until a balance exists`,
        { payment_modes: modes },
      );
      creditRestoreWrites.push(
        db.SaleWorkflow.update(
          {
            payment_type: restoreType,
            status: nextStatus,
            history: nextHistory,
          },
          {
            where: saleWorkflowByInvoiceWhere(facilityId, row.sale_code),
          },
        ).catch(() => {
          remainingCredit.push(row);
        }),
      );
    }
    if (creditRestoreWrites.length) {
      await Promise.all(creditRestoreWrites);
    }
    creditRows.length = 0;
    creditRows.push(...remainingCredit);

    creditRows.forEach((r) => {
      if (r.split_progress?.cash_by)
        collectorIds.add(String(r.split_progress.cash_by));
      if (r.split_progress?.transfer_by)
        collectorIds.add(String(r.split_progress.transfer_by));
    });

    if (collectorIds.size && db.users) {
      try {
        const users = await db.users.findAll({
          where: { id: [...collectorIds] },
          attributes: ["id", "firstname", "lastname", "username"],
        });
        const nameById = {};
        users.forEach((u) => {
          nameById[String(u.id)] =
            [u.firstname, u.lastname].filter(Boolean).join(" ").trim() ||
            u.username ||
            String(u.id);
        });
        const applyNames = (r) => {
          if (!r.split_progress) return;
          if (!r.split_progress.cash_by_name && r.split_progress.cash_by) {
            r.split_progress.cash_by_name =
              nameById[String(r.split_progress.cash_by)] || null;
          }
          if (
            !r.split_progress.transfer_by_name &&
            r.split_progress.transfer_by
          ) {
            r.split_progress.transfer_by_name =
              nameById[String(r.split_progress.transfer_by)] || null;
          }
        };
        pendingRows.forEach(applyNames);
        creditRows.forEach(applyNames);
      } catch (_) {
        /* ignore name lookup failures */
      }
    }

    // Credit approval that skipped Apply Deposit left the sale ledger queued.
    // Put those invoices back on Apply Deposit so the deposit can still be posted.
    const skippedSaves = [];
    const depositSeen = new Set(
      (depositPending || []).map((r) => String(r.sale_code || "")),
    );
    for (const row of skippedDeposit) {
      if (!depositSkippedBeforeLedger(row)) continue;
      row.status = "awaiting_payment";
      row.history = pushHistory(
        row.history,
        "awaiting_payment",
        row.updated_by || row.created_by,
        "Returned to Apply Deposit — credit was approved before the deposit was applied",
      );
      if (typeof row.changed === "function") row.changed("history", true);
      const code = String(row.sale_code || "");
      if (code && !depositSeen.has(code)) {
        depositPending.push(row);
        depositSeen.add(code);
      }
      skippedSaves.push(row.save().catch(() => {}));
    }
    if (skippedSaves.length) {
      await Promise.all(skippedSaves);
    }

    const depositRows = depositPending.map((r) => {
      const plain = r.toJSON();
      const meta = stageMeta(plain.status);
      const history = normalizeHistory(plain.history);
      const modes = paymentModesFromHistory(history);
      const split_progress = buildSplitProgressForRow({ ...plain, history });
      return {
        ...plain,
        history,
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "teal",
        amount: Number(plain.amount) || 0,
        payment_modes: modes,
        split_progress,
        credit_after_deposit: historyHasCreditAfterDeposit(history),
        collect_after_deposit: historyHasCollectAfterDeposit(history),
      };
    });

    const depositCustomerNos = [
      ...new Set(
        [
          ...depositRows.map((r) => r.customer_no),
          ...creditRows.map((r) => r.customer_no),
          ...pendingRows
            .filter(
              (r) => String(r.payment_type || "").toLowerCase() === "credit_split",
            )
            .map((r) => r.customer_no),
        ].filter(Boolean),
      ),
    ];
    const creditSpecs = [];
    for (const row of pendingRows) {
      if (String(row.payment_type || "").toLowerCase() !== "credit_split") {
        continue;
      }
      const creditPortion = Number(row.split_progress?.credit_allocated) || 0;
      const extraAmount = creditPortion > 0.05 ? creditPortion : 0;
      creditSpecs.push({
        row,
        extraAmount,
        excludeInvoiceRef: row.sale_code,
        overLimitIfExtra: true,
      });
    }
    for (const row of creditRows) {
      creditSpecs.push({
        row,
        extraAmount: Number(row.amount) || 0,
        excludeInvoiceRef: row.sale_code,
      });
    }
    const parts = await loadCreditLimitParts(
      facilityId,
      depositCustomerNos,
      [
        ...creditSpecs.map((s) => s.excludeInvoiceRef),
        ...depositRows.map((r) => r.sale_code),
      ],
    );
    const depositBalByCustomer = new Map();
    for (const cno of depositCustomerNos) {
      const key = String(cno);
      depositBalByCustomer.set(
        key,
        Number(parts.balsMap.get(key)?.deposit) || 0,
      );
    }
    for (const row of [...depositRows, ...creditRows]) {
      row.deposit_available =
        depositBalByCustomer.get(String(row.customer_no || "")) || 0;
      row.credit_remainder = Number(
        Math.max(
          0,
          (Number(row.amount) || 0) -
            (Number(row.deposit_available) || 0) -
            (Number(row.split_progress?.collected_total) || 0) -
            (Number(row.split_progress?.credit_allocated) || 0),
        ).toFixed(2),
      );
    }
    for (const row of depositRows) {
      const modes = Array.isArray(row.payment_modes) ? row.payment_modes : [];
      if (!row.credit_after_deposit && !modes.includes("credit")) continue;
      if (row.credit_limit != null) continue;
      const remainder = Number(row.credit_remainder) || 0;
      const extraAmount =
        remainder > 0.05 ? remainder : Number(row.amount) || 0;
      creditSpecs.push({
        row,
        extraAmount,
        excludeInvoiceRef: row.sale_code,
      });
    }
    for (const spec of creditSpecs) {
      const no = String(spec.row.customer_no || "").trim();
      const check = creditCheckFromParts(
        parts.customerByNo.get(no),
        parts.balsMap.get(no),
        spec.extraAmount,
        parts.arByRef.get(String(spec.excludeInvoiceRef || "").trim()) || 0,
      );
      applyCreditCheckFields(spec.row, check);
      if (spec.overLimitIfExtra) {
        spec.row.credit_over_limit =
          spec.extraAmount > 0.05 ? check.overLimit : false;
      }
    }

    // Discounted invoices awaiting approval before Verification Points
    const discountRows = discountPending.map((r) => {
      const plain = r.toJSON();
      const meta = stageMeta(plain.status);
      return {
        ...plain,
        history: normalizeHistory(plain.history),
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "orange",
        amount: Number(plain.amount) || 0,
      };
    });

    // Mode Switch tab: only invoices with a pending payment-mode approval.
    // Unpaid invoices stay on Cash / Transfer / POS / Credit until someone
    // actually requests a switch. Do not date-filter — requests stay visible
    // until they are approved or rejected.
    const modeByCode = new Map();
    for (const r of modePending) {
      modeByCode.set(String(r.sale_code), r);
    }
    for (const r of modePaidCandidates) {
      if (!getPendingPaymentMode(r.history)) continue;
      const code = String(r.sale_code);
      if (!modeByCode.has(code)) modeByCode.set(code, r);
    }
    const modeRows = [...modeByCode.values()]
      .map((r) => {
        const plain = r.toJSON();
        const meta = stageMeta(plain.status);
        const history = normalizeHistory(plain.history);
        const pending_mode = getPendingPaymentMode(history);
        return {
          ...plain,
          history,
          payment_modes: paymentModesFromHistory(history),
          status_label: meta?.label || plain.status,
          status_color: meta?.color || "indigo",
          amount: Number(plain.amount) || 0,
          pending_payment_mode: pending_mode,
          proposed_payment_type: pending_mode?.to || null,
        };
      })
      .filter(
        (row) =>
          row.status === "awaiting_payment_mode_approval" ||
          Boolean(row.pending_payment_mode?.to),
      );

    // Tag queues with posted discounts; pull skipped discounted invoices into Discount tab
    const queueCodes = [
      ...pendingRows,
      ...creditRows,
      ...depositRows,
      ...discountRows,
    ]
      .map((r) => r.sale_code)
      .filter(Boolean);
    let todayDiscountCodes = [];
    if (db.CustomerEntry) {
      const todayDiscounts = await db.CustomerEntry.findAll({
        where: {
          facilityId,
          type: "discount",
          created_at: {
            [Op.gte]: sqlDayStart(todayYmd),
            [Op.lt]: sqlDayEndExclusive(todayYmd),
          },
        },
        attributes: ["receiptNo", "cost", "description"],
      });
      todayDiscountCodes = todayDiscounts
        .map((r) => String(r.receiptNo || "").trim())
        .filter(Boolean);
    }
    const discountMap = await loadDiscountBySaleCode(facilityId, [
      ...queueCodes,
      ...todayDiscountCodes,
    ]);
    [...pendingRows, ...creditRows, ...depositRows, ...discountRows].forEach(
      (row) => applyDiscountMeta(row, discountMap),
    );

    const extraDiscountCodes = todayDiscountCodes.filter(
      (code) => !queueCodes.includes(code),
    );
    if (extraDiscountCodes.length) {
      const extraWhere = {
        facility_id: facilityId,
        sale_code: extraDiscountCodes,
        status: [
          "awaiting_discount_approval",
          "awaiting_credit_approval",
          "awaiting_cashier_confirm",
          "awaiting_payment",
        ],
      };
      if (branchId && branchId !== "all") {
        const bid = parseInt(branchId, 10);
        if (Number.isFinite(bid) && bid > 0) extraWhere.branch_id = bid;
      }
      const extraRows = await db.SaleWorkflow.findAll({
        where: extraWhere,
        order: [["created_at", "DESC"]],
        limit: 200,
      });
      for (const r of extraRows) {
        const code = String(r.sale_code || "").trim();
        if (discountRows.some((d) => String(d.sale_code) === code)) continue;
        const plain = r.toJSON();
        const meta = stageMeta(plain.status);
        discountRows.push(
          applyDiscountMeta(
            {
              ...plain,
              history: normalizeHistory(plain.history),
              status_label: meta?.label || plain.status,
              status_color: meta?.color || "orange",
              amount: Number(plain.amount) || 0,
            },
            discountMap,
          ),
        );
      }
    }

    const HOLD_FOR_DISCOUNT = new Set([
      "awaiting_discount_approval",
      "awaiting_credit_approval",
      "awaiting_cashier_confirm",
      "awaiting_payment",
    ]);
    const shouldHoldForDiscount = (row) =>
      row.status === "awaiting_discount_approval" ||
      (row.has_discount &&
        !historyHasDiscountApproved(row.history) &&
        HOLD_FOR_DISCOUNT.has(row.status));

    const pullIntoDiscount = (list) => {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const row = list[i];
        const pt = String(row.payment_type || "").toLowerCase();
        if (pt === "deposit" || pt === "apply_deposit") continue;
        if (!shouldHoldForDiscount(row)) continue;
        if (
          !discountRows.some((d) => String(d.sale_code) === String(row.sale_code))
        ) {
          discountRows.push(row);
        }
        if (row.status !== "awaiting_discount_approval") {
          list.splice(i, 1);
        }
      }
    };
    pullIntoDiscount(pendingRows);
    pullIntoDiscount(creditRows);
    pullIntoDiscount(depositRows);

    // Apply Deposit invoices stay on Apply Deposit until the deposit is confirmed.
    // Cash leftover then appears on Cash; credit leftover on Credit.

    const summary = {
      pending_cash: 0,
      pending_transfer: 0,
      pending_split: 0,
      pending_credit: 0,
      pending_deposit: 0,
      pending_discount: 0,
      pending_mode: 0,
      pending_count: pendingRows.length,
      pending_total: 0,
    };
    for (const row of pendingRows) {
      const amt = Number(row.amount) || 0;
      summary.pending_total += amt;
      const pt = String(row.payment_type || "").toLowerCase();
      if (pt === "cash") summary.pending_cash += amt;
      else if (pt === "transfer" || pt === "bank") summary.pending_transfer += amt;
      else if (pt === "card") summary.pending_card = (summary.pending_card || 0) + amt;
      else if (pt === "split") summary.pending_split += amt;
      else if (pt === "credit_split") summary.pending_credit += amt;
    }
    for (const row of creditRows) {
      const amt = Number(row.amount) || 0;
      summary.pending_credit += amt;
      if (ct === "credit" || !ct) summary.pending_total += amt;
    }
    for (const row of depositRows) {
      const amt = Number(row.amount) || 0;
      summary.pending_deposit += amt;
      if (ct === "deposit" || !ct) summary.pending_total += amt;
    }
    for (const row of discountRows) {
      const amt = Number(row.amount) || 0;
      summary.pending_discount += amt;
      if (ct === "discount" || !ct) summary.pending_total += amt;
    }
    for (const row of modeRows) {
      const amt = Number(row.amount) || 0;
      summary.pending_mode += amt;
      if (ct === "mode" || !ct) summary.pending_total += amt;
    }
    if (ct === "credit") {
      summary.pending_count = creditRows.length;
    } else if (ct === "deposit") {
      summary.pending_count = depositRows.length;
    } else if (ct === "discount") {
      summary.pending_count = discountRows.length;
    } else if (ct === "mode") {
      summary.pending_count = modeRows.length;
    }

    // Today's confirmed payments from customer_entries (invoice collections + advances)
    // Use history date range so summary cards match History fetch
    const todayReplacements = {
      facilityId,
      histFrom,
      histTo,
      histFromStart: sqlDayStart(histFrom),
      histToEnd: sqlDayEndExclusive(histTo),
    };
    let branchClause = "";
    let collectorClause = "";
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid) && bid > 0) {
        todayReplacements.branchId = bid;
        branchClause = "AND ce.branch_id = :branchId";
      }
    }
    if (cashierUserId) {
      todayReplacements.cashierUserId = cashierUserId;
      collectorClause = "AND ce.created_by = :cashierUserId";
    }

    const historyWhere = {
      facility_id: facilityId,
      status: [
        "payment_confirmed",
        "invoice_separation",
        "final_invoice",
        "warehouse_picking",
        "dual_signature",
        "goods_released",
        "completed",
        "credit_approved",
        "reversed",
        "cancelled",
      ],
      payment_type: [
        "cash",
        "transfer",
        "bank",
        "card",
        "split",
        "credit",
        "credit_split",
        "deposit",
        "apply_credit",
      ],
      updated_at: {
        [Op.gte]: sqlDayStart(histFrom),
        [Op.lt]: sqlDayEndExclusive(histTo),
      },
    };
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid) && bid > 0) historyWhere.branch_id = bid;
    }
    if (ct === "cash") historyWhere.payment_type = ["cash", "split", "credit_split"];
    else if (ct === "transfer")
      historyWhere.payment_type = ["transfer", "bank", "split", "credit_split"];
    else if (ct === "card")
      historyWhere.payment_type = ["card", "split", "credit_split"];
    else if (ct === "split") historyWhere.payment_type = ["split", "credit_split"];
    else if (ct === "credit") historyWhere.payment_type = ["credit"];
    else if (ct === "deposit") historyWhere.payment_type = ["deposit"];
    else if (ct === "apply_credit") historyWhere.payment_type = ["apply_credit"];

    const [
      todayRows,
      tillSpend,
      handed,
      approvedCreditTodayRows,
      advanceRows,
      history,
    ] = await Promise.all([
      db.sequelize.query(
        `SELECT
           ce.entry_id,
           ce.mode_of_payment,
           ce.bank_account_id,
           ce.cost
         FROM customer_entries ce
         WHERE ce.facilityId = :facilityId
           AND ce.type = 'deposit'
           AND ce.cost > 0
           AND ce.created_at >= :histFromStart
           AND ce.created_at < :histToEnd
           AND (
             ce.description LIKE 'Sale payment%'
             OR ce.link_id LIKE 'INV-%'
             OR ce.receiptNo LIKE 'INV-%'
             OR ce.receiptNo LIKE 'AD-%'
             OR ce.description LIKE '%advance%'
             OR ce.description LIKE '%Advance%'
             OR ce.description LIKE '%Verification Points advance%' OR ce.description LIKE '%Collection Points advance%'
           )
           ${branchClause}
           ${collectorClause}`,
        {
          replacements: todayReplacements,
          type: db.Sequelize.QueryTypes.SELECT,
        },
      ),
      loadTillSpend({
        facilityId,
        fromDate: histFrom,
        toDate: histTo,
        cashierUserId: cashierUserId || null,
      }),
      loadHandedToSafe({
        facilityId,
        fromDate: histFrom,
        toDate: histTo,
        cashierUserId: cashierUserId || null,
      }),
      db.sequelize.query(
        `SELECT
           COALESCE(SUM(sw.amount), 0) AS total,
           COUNT(*) AS cnt
         FROM sale_workflows sw
         WHERE sw.facility_id = :facilityId
           AND sw.payment_type IN ('credit')
           AND sw.status IN (
             'credit_approved',
             'invoice_separation',
             'final_invoice',
             'warehouse_picking',
             'dual_signature',
             'goods_released',
             'completed'
           )
           AND sw.amount > 0
           AND sw.updated_at >= :histFromStart
           AND sw.updated_at < :histToEnd
           ${
             branchId && branchId !== "all" && Number.isFinite(parseInt(branchId, 10))
               ? "AND sw.branch_id = :branchId"
               : ""
           }`,
        {
          replacements: todayReplacements,
          type: db.Sequelize.QueryTypes.SELECT,
        },
      ),
      db.sequelize.query(
        `SELECT
           ce.entry_id,
           ce.receiptNo AS sale_code,
           ce.link_id AS link_id,
           ce.customerNo AS customer_no,
           COALESCE(c.fullname, ce.customerNo) AS customer_name,
           ce.mode_of_payment AS payment_type,
           ce.cost AS amount,
           ce.description,
           ce.created_at AS updated_at,
           ce.created_at AS createdAt
         FROM customer_entries ce
         LEFT JOIN customers c
           ON c.customerNo = ce.customerNo
          AND c.facilityId = ce.facilityId
         WHERE ce.facilityId = :facilityId
           AND ce.type = 'deposit'
           AND ce.cost > 0
           AND (
             ce.receiptNo LIKE 'AD-%'
             OR ce.description LIKE '%advance%'
             OR ce.description LIKE '%Advance%'
             OR ce.description LIKE '%collection points advance%'
             OR ce.description LIKE '%Collection Points advance%'
             OR ce.description LIKE '%verification points advance%'
             OR ce.description LIKE '%Verification Points advance%'
           )
           AND (
             ce.description NOT LIKE 'Sale payment%'
           )
           AND ce.created_at >= :histFromStart
           AND ce.created_at < :histToEnd
           ${branchClause}
           ${collectorClause}
         ORDER BY ce.created_at DESC
         LIMIT 300`,
        {
          replacements: todayReplacements,
          type: db.Sequelize.QueryTypes.SELECT,
        },
      ),
      db.SaleWorkflow.findAll({
        where: historyWhere,
        order: [["updated_at", "DESC"]],
        limit: 120,
      }),
    ]);

    const dashboardBranchId =
      branchId && branchId !== "all" && Number.isFinite(parseInt(branchId, 10))
        ? parseInt(branchId, 10)
        : 0;
    const [posAccounts, reclassMap] = await Promise.all([
      loadPosTillAccounts(facilityId),
      loadCashToPosReclass({
        facilityId,
        fromDate: histFrom,
        toDate: histTo,
        branchId: dashboardBranchId,
      }),
    ]);

    let collected_cash = 0;
    let collected_transfer = 0;
    let collected_card = 0;
    for (const row of todayRows || []) {
      const sides = collectionSideAmounts(row, posAccounts.ids, reclassMap);
      collected_cash += sides.cash;
      collected_card += sides.card;
      collected_transfer += sides.transfer;
    }

    const imprest_cash = tillMoney(tillSpend.imprest?.cash);
    const imprest_card = tillMoney(tillSpend.imprest?.card);
    const imprest_transfer = tillMoney(tillSpend.imprest?.transfer);
    const pay_bills_cash = tillMoney(tillSpend.payBills?.cash);
    const pay_bills_card = tillMoney(tillSpend.payBills?.card);
    const pay_bills_transfer = tillMoney(tillSpend.payBills?.transfer);
    const cash_transfers_out = tillMoney(tillSpend.cashTransfers?.cash);
    const user_till_in = tillMoney(tillSpend.userTillTransfers?.in?.cash);
    const user_till_out = tillMoney(tillSpend.userTillTransfers?.out?.cash);
    const expenses_cash = tillMoney(tillSpend.cash);
    const expenses_card = tillMoney(tillSpend.card);
    const expenses_transfer = tillMoney(tillSpend.transfer);
    const handed_cash = tillMoney(handed.cash);
    const handed_card = tillMoney(handed.card);
    const handed_transfer = tillMoney(handed.transfer);
    const retire_cash = retireAfterHandIn(
      collected_cash + user_till_in,
      expenses_cash,
      handed_cash,
    );
    const retire_card = retireAfterHandIn(
      collected_card,
      expenses_card,
      handed_card,
    );
    const retire_transfer = retireAfterHandIn(
      collected_transfer,
      expenses_transfer,
      handed_transfer,
    );

    const approved_credit_today =
      Number(approvedCreditTodayRows?.[0]?.total) || 0;
    const approved_credit_count_today =
      Number(approvedCreditTodayRows?.[0]?.cnt) || 0;

    const advance_history = (advanceRows || []).map((r) => {
      const mode = String(r.payment_type || "").toLowerCase().trim();
      const desc = String(r.description || "");
      const isDepositApply =
        mode === "advance" || /^advance applied/i.test(desc);
      let payment_type = "cash";
      if (isDepositApply) {
        payment_type = "deposit";
      } else if (
        mode === "bank" ||
        mode === "transfer" ||
        mode === "bank transfer" ||
        mode === "cheque"
      ) {
        payment_type = "transfer";
      } else if (
        mode === "split" ||
        mode === "cash+transfer" ||
        mode === "cash + transfer"
      ) {
        payment_type = "split";
      } else if (mode === "cash") {
        payment_type = "cash";
      }
      const invoiceRef = String(r.link_id || "").trim();
      return {
        id: `adv-${r.entry_id}`,
        sale_code: isDepositApply
          ? invoiceRef || r.sale_code || `AA-${r.entry_id}`
          : r.sale_code || `AD-${r.entry_id}`,
        customer_no: r.customer_no || "",
        customer_name: r.customer_name || "",
        payment_type,
        amount: Number(r.amount) || 0,
        status: isDepositApply ? "deposit_applied" : "customer_advance",
        status_label: isDepositApply ? "Deposit applied" : "Customer Deposit",
        kind: isDepositApply ? "deposit_applied" : "customer_advance",
        description: desc,
        updated_at: r.updated_at,
        createdAt: r.createdAt,
      };
    });

    let applied_deposit_today = 0;
    let applied_deposit_count_today = 0;
    for (const row of advance_history) {
      if (row.kind === "deposit_applied") {
        applied_deposit_today += Number(row.amount) || 0;
        applied_deposit_count_today += 1;
      }
    }

    const workflowHistory = history.map((r) => {
      const plain = r.toJSON();
      const hist = normalizeHistory(plain.history);
      return {
        ...plain,
        kind: "invoice",
        history: hist,
        payment_modes: paymentModesFromHistory(hist),
        split_progress: buildSplitProgressForRow({ ...plain, history: hist }),
        status_label:
          SALE_WORKFLOW_STAGES.find((s) => s.id === plain.status)?.label ||
          plain.status,
        amount: Number(plain.amount) || 0,
      };
    });

    // Fully applied deposits store remaining due as 0 — show invoice total instead
    const depositZeroCodes = [
      ...new Set(
        workflowHistory
          .filter(
            (r) =>
              String(r.payment_type || "").toLowerCase() === "deposit" &&
              !(Number(r.amount) > 0.009) &&
              r.sale_code,
          )
          .map((r) => r.sale_code),
      ),
    ];
    if (depositZeroCodes.length) {
      const invRows = await db.sequelize.query(
        `SELECT invoice_ref, amount
         FROM invoices
         WHERE facility_id = :facilityId
           AND invoice_ref IN (:depositZeroCodes)`,
        {
          replacements: { facilityId, depositZeroCodes },
          type: db.Sequelize.QueryTypes.SELECT,
        },
      );
      const amtByRef = {};
      for (const row of invRows || []) {
        amtByRef[String(row.invoice_ref)] = Number(row.amount) || 0;
      }
      for (const row of workflowHistory) {
        if (
          String(row.payment_type || "").toLowerCase() === "deposit" &&
          !(Number(row.amount) > 0.009)
        ) {
          const invAmt = amtByRef[String(row.sale_code)] || 0;
          if (invAmt > 0) row.amount = invAmt;
        }
      }
    }

    const histDiscountMap = await loadDiscountBySaleCode(
      facilityId,
      workflowHistory.map((r) => r.sale_code).filter(Boolean),
    );
    workflowHistory.forEach((row) => applyDiscountMeta(row, histDiscountMap));

    const workflowSaleCodes = new Set(
      workflowHistory.map((r) => String(r.sale_code || "")).filter(Boolean),
    );
    const advanceHistoryDeduped = advance_history.filter((r) => {
      // Only invoice deposit applications belong on Verification Points.
      // Customer advances (AD-*) are listed under Received Payment.
      if (r.kind !== "deposit_applied") return false;
      return !workflowSaleCodes.has(String(r.sale_code || ""));
    });

    // Merge advances into history (newest first)
    const mergedHistory = [...workflowHistory, ...advanceHistoryDeduped].sort(
      (a, b) =>
        new Date(b.updated_at || b.createdAt || 0) -
        new Date(a.updated_at || a.createdAt || 0),
    );

    // `row.amount` on these queue rows is the amount OUTSTANDING for the
    // current step (it gets reduced as deposits/splits are applied — see
    // customer.js applyCustomerAdvanceToInvoices). That is correct for
    // driving collection math, but confusing to show as "Amount due" in the
    // queue — e.g. a ₦49,500 invoice with ₦40,500 deposit applied shows
    // "₦9,000" with no indication of the real invoice size. Look up the
    // untouched original total from `invoices` (keyed by invoice_ref) and
    // expose it separately as `invoice_amount` so the UI can show the real
    // invoice amount up top and the remaining/credit portion underneath.
    const invoiceAmountRows = [
      ...pendingRows,
      ...creditRows,
      ...depositRows,
      ...discountRows,
      ...modeRows,
    ];
    const invoiceAmountCodes = [
      ...new Set(
        invoiceAmountRows.map((r) => String(r.sale_code || "")).filter(Boolean),
      ),
    ];
    if (invoiceAmountCodes.length) {
      try {
        const invRows = await db.sequelize.query(
          `SELECT invoice_ref, amount
           FROM invoices
           WHERE facility_id = :facilityId
             AND invoice_ref IN (:invoiceAmountCodes)`,
          {
            replacements: { facilityId, invoiceAmountCodes },
            type: db.Sequelize.QueryTypes.SELECT,
          },
        );
        const invoiceAmtByRef = {};
        for (const r of invRows || []) {
          invoiceAmtByRef[String(r.invoice_ref)] = Number(r.amount) || 0;
        }
        for (const row of invoiceAmountRows) {
          const invAmt = invoiceAmtByRef[String(row.sale_code)];
          row.invoice_amount = invAmt > 0 ? invAmt : Number(row.amount) || 0;
        }
      } catch (_) {
        // Non-fatal — fall back to row.amount on the frontend.
      }
    }

    return res.json({
      success: true,
      results: {
        pending: pendingRows,
        credit_pending: creditRows,
        deposit_pending: depositRows,
        discount_pending: discountRows,
        mode_pending: modeRows,
        history: mergedHistory.slice(0, 120),
        advance_history,
        summary: {
          ...summary,
          collected_cash_today: collected_cash,
          collected_transfer_today: collected_transfer,
          collected_card_today: collected_card,
          collected_today: collected_cash + collected_transfer + collected_card,
          expenses_cash_today: expenses_cash,
          expenses_card_today: expenses_card,
          expenses_transfer_today: expenses_transfer,
          imprest_cash_today: imprest_cash,
          imprest_card_today: imprest_card,
          imprest_transfer_today: imprest_transfer,
          pay_bills_cash_today: pay_bills_cash,
          pay_bills_card_today: pay_bills_card,
          pay_bills_transfer_today: pay_bills_transfer,
          cash_transfers_out_today: cash_transfers_out,
          user_till_transfers_in_today: user_till_in,
          user_till_transfers_out_today: user_till_out,
          handed_cash_today: handed_cash,
          handed_card_today: handed_card,
          handed_transfer_today: handed_transfer,
          retire_cash_today: retire_cash,
          retire_card_today: retire_card,
          retire_transfer_today: retire_transfer,
          approved_credit_today,
          approved_credit_count_today,
          applied_deposit_today,
          applied_deposit_count_today,
          history_from: histFrom,
          history_to: histTo,
        },
      },
    });
  } catch (err) {
    console.error("getCashierDashboard:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to load cashier dashboard",
    });
  }
};

/**
 * Invoice Separation queue + history of previously separated sales.
 */
exports.getSeparationDashboard = async (req, res) => {
  try {
    const { facilityId } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const pendingStatuses = [...SEPARATION_QUEUE_STATUSES];
    const historyStatuses = [
      "warehouse_picking",
      "dual_signature",
      "goods_released",
      "completed",
    ];
    const dateParam = String(req.query.historyDate || req.query.date || "").trim();
    const historyDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? dateParam
      : moment().format("YYYY-MM-DD");

    const mapWorkflow = (r) => {
      const plain = r.toJSON ? r.toJSON() : r;
      const meta = stageMeta(plain.status);
      const history = normalizeHistory(plain.history);
      const pending_mode = getPendingPaymentMode(history);
      return {
        ...plain,
        history,
        pending_payment_mode: pending_mode,
        proposed_payment_type: pending_mode?.to || null,
        status_label: meta?.label || plain.status,
        status_color: meta?.color || "slate",
        amount: Number(plain.amount) || 0,
      };
    };

    const [pending, parkedModeRows, historyRows] = await Promise.all([
      db.SaleWorkflow.findAll({
        where: {
          facility_id: facilityId,
          status: { [Op.in]: pendingStatuses },
        },
        order: [["updated_at", "DESC"]],
        limit: 200,
      }),
      db.SaleWorkflow.findAll({
        where: {
          facility_id: facilityId,
          status: "awaiting_payment_mode_approval",
        },
        order: [["updated_at", "DESC"]],
        limit: 200,
      }),
      db.SaleWorkflow.findAll({
        where: {
          facility_id: facilityId,
          status: { [Op.in]: historyStatuses },
          updated_at: {
            [Op.gte]: sqlDayStart(historyDate),
            [Op.lt]: sqlDayEndExclusive(historyDate),
          },
        },
        order: [["updated_at", "DESC"]],
        limit: 200,
      }),
    ]);
    const pendingByCode = new Map(
      pending.map((r) => [String(r.sale_code), r]),
    );
    for (const r of parkedModeRows) {
      const prev = getPendingPaymentMode(r.history)?.previous_status;
      if (!isSeparationQueueStatus(prev)) continue;
      const code = String(r.sale_code);
      if (!pendingByCode.has(code)) pendingByCode.set(code, r);
    }
    const pendingMerged = [...pendingByCode.values()];

    const historySaleCodes = historyRows.map((r) => r.sale_code).filter(Boolean);
    let packsBySale = new Map();
    if (historySaleCodes.length && db.SaleFulfillment) {
      const packs = await db.SaleFulfillment.findAll({
        where: {
          facility_id: facilityId,
          sale_code: { [Op.in]: historySaleCodes },
        },
        include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
        order: [["branch_id", "ASC"]],
      });
      const enriched = await enrichFulfillments(packs);
      for (const pack of enriched) {
        const key = pack.sale_code;
        if (!packsBySale.has(key)) packsBySale.set(key, []);
        packsBySale.get(key).push(pack);
      }
    }

    const history = historyRows.map((r) => {
      const mapped = mapWorkflow(r);
      const packs = packsBySale.get(mapped.sale_code) || [];
      const printedCount = packs.filter(
        (p) => p.printed_at || ["printed", "collecting", "collected"].includes(p.status),
      ).length;
      return {
        ...mapped,
        pack_count: packs.length,
        packs_printed: printedCount,
        packs,
        separated_at:
          [...normalizeHistory(mapped.history)]
            .reverse()
            .find((h) =>
              String(h.note || "")
                .toLowerCase()
                .includes("separat") ||
              h.status === "warehouse_picking",
            )?.at || mapped.updated_at || mapped.updatedAt,
      };
    });

    return res.json({
      success: true,
      results: {
        pending: pendingMerged.map(mapWorkflow),
        history,
        summary: {
          pending_count: pendingMerged.length,
          history_count: history.length,
          history_date: historyDate,
          packs_total: history.reduce((s, r) => s + (r.pack_count || 0), 0),
        },
      },
    });
  } catch (err) {
    console.error("getSeparationDashboard:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to load separation dashboard",
    });
  }
};

/**
 * Cashier collects payment for an invoice awaiting confirmation.
 * Posts Dr Cash/Bank, Cr A/R and advances workflow to payment_confirmed.
 */
exports.cashierConfirmPayment = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      saleCode,
      sale_code,
      workflowId,
      workflow_id,
      updated_by,
      note,
      payment_splits = [],
      cashier_type,
    } = req.body;

    const locked = await findLockedWorkflowForCollection({
      facilityId,
      saleCode: saleCode || sale_code,
      workflowId: workflowId || workflow_id,
      transaction,
    });
    if (locked.error) {
      await transaction.rollback();
      return res.status(locked.status || 400).json({
        success: false,
        message: locked.error,
        already_processed: Boolean(locked.already_processed),
        code: locked.code || undefined,
        processed_by: locked.processed_by || undefined,
      });
    }
    const row = locked.row;

    const missingInvoice = await missingSalesInvoiceMessage(
      row.facility_id,
      row.sale_code,
      row.amount,
      transaction,
    );
    if (missingInvoice) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: missingInvoice,
      });
    }

    let collectorName =
      String(req.body.collector_name || req.body.updated_by_name || "").trim() ||
      null;
    if (!collectorName && updated_by && db.users) {
      try {
        const u = await db.users.findByPk(updated_by, {
          attributes: ["firstname", "lastname", "username"],
          transaction,
        });
        if (u) {
          collectorName =
            [u.firstname, u.lastname].filter(Boolean).join(" ").trim() ||
            u.username ||
            null;
        }
      } catch (_) {
        /* ignore */
      }
    }

    if (
      row.status !== "awaiting_cashier_confirm" &&
      row.status !== "awaiting_payment"
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Invoice is not awaiting cashier payment (status: ${row.status})`,
      });
    }

    const paymentType = String(row.payment_type || "").toLowerCase();
    if (paymentType === "credit") {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Credit invoices must be approved on the Credit tab at Verification Points — they cannot be collected as cash/transfer",
      });
    }
    const mixedSplit = workflowCollectsAsSplit(row);
    if (
      (paymentType === "deposit" || paymentType === "apply_credit") &&
      !mixedSplit
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          paymentType === "apply_credit"
            ? "Apply Credit invoices must be settled on Apply Credit — they cannot be collected as cash/transfer"
            : "Deposit invoices must be settled on Apply Deposit — they cannot be collected as cash/transfer",
      });
    }
    // collection_side / cashier_type here is the active collection tab for this request
    // (Cash Collection vs Transfer Collection), not a user profile field.
    const ct = String(
      req.body.collection_side || cashier_type || "",
    )
      .toLowerCase()
      .trim();
    if (
      ct === "cash" &&
      paymentType !== "cash" &&
      !isSplitPaymentType(paymentType) &&
      !mixedSplit
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Use Cash Collection for cash invoices only",
      });
    }
    if (
      ct === "transfer" &&
      paymentType !== "transfer" &&
      paymentType !== "bank" &&
      !isSplitPaymentType(paymentType) &&
      !mixedSplit
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Use Transfer Collection for transfer invoices only",
      });
    }
    if (
      ct === "card" &&
      paymentType !== "card" &&
      !isSplitPaymentType(paymentType) &&
      !mixedSplit
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Use POS Collection for POS invoices only",
      });
    }

    const amountDue = Number(row.amount) || 0;
    if (amountDue <= 0) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Invoice amount is missing or zero",
      });
    }

    const collectionSide = String(
      req.body.collection_side || cashier_type || "",
    )
      .toLowerCase()
      .trim();
    const isSplit = mixedSplit || isSplitPaymentType(paymentType);
    const progress = isSplit
      ? getSplitCollectionProgress(row.history)
      : {
          cash: 0,
          transfer: 0,
          cash_done: false,
          transfer_done: false,
          collected_total: 0,
        };

    let rawSplits = Array.isArray(payment_splits)
      ? payment_splits.filter((s) => s && Number(s.amount) > 0)
      : [];
    if (!rawSplits.length) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Provide payment amounts (cash, transfer, and/or card)",
      });
    }

    // Prefer explicit side, else infer from submitted modes (cash-only → cash, etc.)
    let resolvedSide = collectionSide;
    if (
      resolvedSide !== "cash" &&
      resolvedSide !== "transfer" &&
      resolvedSide !== "card"
    ) {
      resolvedSide = inferCollectionSideFromSplits(rawSplits);
    }

    const portionTotal = rawSplits.reduce(
      (sum, s) => sum + (Number(s.amount) || 0),
      0,
    );
    if (portionTotal <= 0) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Payment amount must be greater than zero",
      });
    }

    if (isSplit) {
      // Cash + Transfer: part payment from either point is always allowed
      // (amount may be less than invoice total; advance when cash+transfer = due).
      if (
        resolvedSide === "cash" ||
        resolvedSide === "transfer" ||
        resolvedSide === "card"
      ) {
        const sideModes =
          resolvedSide === "cash"
            ? ["cash", "c"]
            : resolvedSide === "card"
              ? ["card"]
              : ["bank", "transfer", "bank transfer"];
        rawSplits = rawSplits.filter((s) =>
          sideModes.includes(String(s.mode || "").toLowerCase().trim()),
        );
        if (!rawSplits.length) {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message:
              resolvedSide === "cash"
                ? "Cash collection point must submit a cash amount"
                : resolvedSide === "card"
                  ? "Card collection point must submit a card amount"
                  : "Transfer collection point must submit a transfer amount",
          });
        }
      }

      const remaining = Number(
        (amountDue - (progress.collected_total || 0)).toFixed(2),
      );
      if (remaining <= 0.05) {
        await transaction.rollback();
        return res.status(409).json({
          success: false,
          already_processed: true,
          code: "ALREADY_PROCESSED",
          message: "This invoice is already processed.",
        });
      }
      const paidNow = rawSplits.reduce(
        (sum, s) => sum + (Number(s.amount) || 0),
        0,
      );
      if (paidNow - remaining > 0.05) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: `Amount exceeds remaining balance (₦${remaining.toFixed(2)})`,
        });
      }
    } else {
      // Cash-only / transfer-only: full settlement in one step
      if (Math.abs(portionTotal - amountDue) > 0.05) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: `Payment total (${portionTotal}) must equal amount due (${amountDue})`,
        });
      }
    }

    const customer = await db.Customer.findOne({
      where: { customerNo: row.customer_no, facilityId },
      transaction,
    });
    if (!customer?.receivable_code) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Customer ${row.customer_no || ""} has no receivable account`,
      });
    }

    const receivableAccount = await db.AccountCategory.findOne({
      where: {
        code: customer.receivable_code,
        facility_id: facilityId,
      },
      transaction,
    });
    if (!receivableAccount) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Receivable account not found: ${customer.receivable_code}`,
      });
    }

    const saleDate = new Date().toISOString().slice(0, 10);
    const saleRef = row.sale_code;
    const customerCodeLabel = row.customer_no || "";
    const customerNameLabel = String(
      row.customer_name || customer.fullname || customer.company_name || "",
    ).trim();
    const customerPartyLabel = customerNameLabel
      ? `${customerCodeLabel} — ${customerNameLabel}`
      : customerCodeLabel;
    const branchId = row.branch_id || null;
    const ledgerEntries = [];

    await flushPendingSaleLedger(row, transaction);

    for (const split of rawSplits) {
      const modeRaw = String(split.mode || "").toLowerCase().trim();
      const mode =
        modeRaw === "cash" || modeRaw === "c"
          ? "cash"
          : modeRaw === "bank" ||
              modeRaw === "transfer" ||
              modeRaw === "bank transfer" ||
              modeRaw === "card"
            ? "bank"
            : null;
      if (!mode) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "Each payment must be cash, transfer, or card",
        });
      }

      let accountCode = null;
      let bankAccountId = null;
      if (mode === "cash") {
        accountCode = split.accountHead?.head || split.account_code || null;
        bankAccountId = toBankAccountId(accountCode);
        if (!accountCode) {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message: "Cash account is required",
          });
        }
      } else {
        const bankId = split.bankAccount?.id || split.bank_account_id;
        if (!bankId) {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message:
              modeRaw === "card"
                ? "Bank account is required for card"
                : "Bank account is required for transfer",
          });
        }
        const bank = await db.bank_account.findOne({
          where: { id: bankId, facilityId, status: "active" },
          transaction,
        });
        if (!bank?.head) {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message: "Bank account not found or inactive",
          });
        }
        const channel =
          String(bank.channel || "bank").trim().toLowerCase() === "pos"
            ? "pos"
            : "bank";
        const wantsPos = modeRaw === "card" || resolvedSide === "card";
        if (wantsPos && channel !== "pos") {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message:
              "POS payments must use an account whose type is POS. Set that in Admin → Settings → Bank setup.",
          });
        }
        if (!wantsPos && channel === "pos") {
          await transaction.rollback();
          return res.status(400).json({
            success: false,
            message:
              "Transfer payments must use an account whose type is Bank, not POS.",
          });
        }
        accountCode = bank.head;
        bankAccountId = toBankAccountId(bankId);
      }

      const payAccount = await db.AccountCategory.findOne({
        where: { code: accountCode, facility_id: facilityId },
        transaction,
      });
      if (!payAccount) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: `Cash/Bank account not found: ${accountCode}`,
        });
      }

      const payAmt = Number(Number(split.amount).toFixed(2));
      const isCardPay =
        modeRaw === "card" || resolvedSide === "card";
      const modeLabel =
        mode === "cash" ? "cash" : isCardPay ? "card" : "bank";

      ledgerEntries.push({
        transaction_date: saleDate,
        account_code: payAccount.code,
        account_subhead: payAccount.parent_code || payAccount.code,
        dr: payAmt,
        cr: 0,
        account_description: payAccount.description,
        transaction_description: `Sale payment (${modeLabel}) [${customerPartyLabel}] — ${saleRef}`,
        bank_account_id: toBankAccountId(bankAccountId),
        reference_number: saleRef,
        purpose_of_payment: "Cash Sale",
        payee: `${customerCodeLabel} — ${row.customer_name || ""}`.trim(),
        mode_of_payment: modeLabel,
        created_by: updated_by || null,
        facility_id: facilityId,
        branch_id: branchId,
        status: "posted",
        type: "bank",
        transaction_ref: customerCodeLabel,
      });

      ledgerEntries.push({
        transaction_date: saleDate,
        account_code: receivableAccount.code,
        account_subhead:
          receivableAccount.parent_code || receivableAccount.code,
        dr: 0,
        cr: payAmt,
        account_description: receivableAccount.description,
        transaction_description: `Sale settlement (${modeLabel}) [${customerPartyLabel}] — ${saleRef}`,
        bank_account_id: null,
        reference_number: saleRef,
        purpose_of_payment: "Cash Sale",
        payee: `${customerCodeLabel} — ${row.customer_name || ""}`.trim(),
        mode_of_payment: modeLabel,
        created_by: updated_by || null,
        facility_id: facilityId,
        branch_id: branchId,
        status: "posted",
        type: "receivable",
        transaction_ref: customerCodeLabel,
      });

      await db.CustomerEntry.create(
        {
          customerNo: row.customer_no,
          description: `Sale payment (${modeLabel}) — ${saleRef}`,
          qty_in: 0,
          qty_out: 0,
          cost: payAmt,
          amount_paid: payAmt,
          facilityId,
          branch_id: branchId,
          mode_of_payment: modeLabel,
          link_id: saleRef,
          type: "deposit",
          receiptNo: saleRef,
          bank_account_id: toBankAccountId(bankAccountId),
          created_by: updated_by || null,
        },
        { transaction },
      );

      if (
        isSplit &&
        (resolvedSide === "cash" ||
          resolvedSide === "transfer" ||
          resolvedSide === "card")
      ) {
        const side =
          resolvedSide === "cash"
            ? "cash"
            : resolvedSide === "card"
              ? "card"
              : "transfer";
        const sideTitle =
          side === "cash" ? "Cash" : side === "card" ? "Card" : "Transfer";
        setWorkflowHistory(
          row,
          pushHistory(
            row.history,
            "awaiting_cashier_confirm",
            updated_by,
            `${sideTitle} portion collected ₦${payAmt.toFixed(2)}${
              collectorName ? ` by ${collectorName}` : ""
            }`,
            {
              collection: {
                side,
                amount: payAmt,
                by_name: collectorName,
              },
            },
          ),
        );
      } else if (isSplit) {
        // Both modes in one submit — record each
        const side =
          mode === "cash" ? "cash" : isCardPay ? "card" : "transfer";
        const sideTitle =
          side === "cash" ? "Cash" : side === "card" ? "Card" : "Transfer";
        setWorkflowHistory(
          row,
          pushHistory(
            row.history,
            "awaiting_cashier_confirm",
            updated_by,
            `${sideTitle} portion collected ₦${payAmt.toFixed(2)}${
              collectorName ? ` by ${collectorName}` : ""
            }`,
            {
              collection: {
                side,
                amount: payAmt,
                by_name: collectorName,
              },
            },
          ),
        );
      }
    }

    await db.GeneralLedger.bulkCreate(ledgerEntries, { transaction });

    const updatedProgress = isSplit
      ? getSplitCollectionProgress(row.history)
      : null;
    const creditCover = Number(updatedProgress?.credit_allocated) || 0;
    const covered = Number(
      ((updatedProgress?.collected_total || 0) + creditCover).toFixed(2),
    );
    const fullyPaid = isSplit
      ? covered + 0.05 >= amountDue
      : true;

    if (fullyPaid) {
      row.status = "invoice_separation";
      row.hold_overnight = false;
      setWorkflowHistory(
        row,
        pushHistory(
          row.history,
          "payment_confirmed",
          updated_by,
          note ||
            (isSplit
              ? paymentType === "credit_split"
                ? "Cash + Transfer + Credit fully settled — ready for separation"
                : "Cash + Transfer fully collected — ready for separation"
              : `Payment collected by cashier (${rawSplits
                  .map((s) => `${s.mode}:${s.amount}`)
                  .join(", ")})`),
        ),
      );
      setWorkflowHistory(
        row,
        pushHistory(
          row.history,
          "invoice_separation",
          updated_by,
          "Ready for invoice separation by branch",
        ),
      );
      row.updated_by = updated_by || row.updated_by;
      await persistLockedWorkflow(row, transaction);

      const fulfillments = await ensureSaleFulfillments(
        {
          facilityId,
          saleCode: saleRef,
          createdBy: updated_by,
        },
        transaction,
      );

      await transaction.commit();

      fireSaleWorkflowMail(row, updated_by, { eventLabel: "posted" });

      return res.json({
        success: true,
        last_pay: true,
        message: `Payment confirmed for ${saleRef} — ready for separation`,
        results: {
          ...row.toJSON(),
          status_color: stageMeta(row.status)?.color || "violet",
          next_status: nextStageFor(row.status, row.payment_type),
          split_progress: updatedProgress,
          remaining: 0,
          fulfillments: fulfillments
            ? await enrichFulfillments(fulfillments)
            : [],
        },
      });
    }

    // Partial split — stay at collection points until cash + transfer cover amount due
    row.updated_by = updated_by || row.updated_by;
    await persistLockedWorkflow(row, transaction);
    await transaction.commit();

    const rem = Number(
      (
        amountDue -
        (updatedProgress?.collected_total || 0) -
        (updatedProgress?.credit_allocated || 0)
      ).toFixed(2),
    );
    const sideLabel =
      resolvedSide === "transfer"
        ? "Transfer"
        : resolvedSide === "card"
          ? "Card"
          : resolvedSide === "cash"
            ? "Cash"
            : "Payment";

    fireSaleWorkflowMail(row, updated_by, { eventLabel: "posted" });

    return res.json({
      success: true,
      last_pay: rem <= 0.05,
      message: `${sideLabel} portion recorded for ${saleRef}. Remaining ₦${Math.max(0, rem).toFixed(2)} — collect the next portion, last payment opens print`,
      results: {
        ...row.toJSON(),
        status_color: stageMeta(row.status)?.color || "amber",
        next_status: nextStageFor(row.status, row.payment_type),
        split_progress: updatedProgress,
        partial: rem > 0.05,
        remaining: Math.max(0, rem),
      },
    });
  } catch (err) {
    await transaction.rollback();
    console.error("cashierConfirmPayment:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to confirm payment",
    });
  }
};

/**
 * Credit + Cash + Transfer: after (optional) partial cash/transfer collection,
 * send the unpaid remainder to Credit Approval.
 */
exports.sendCreditRemainder = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      saleCode,
      sale_code,
      workflowId,
      workflow_id,
      updated_by,
      note,
    } = req.body || {};

    const locked = await findLockedWorkflowForCollection({
      facilityId,
      saleCode: saleCode || sale_code,
      workflowId: workflowId || workflow_id,
      transaction,
    });
    if (locked.error) {
      await transaction.rollback();
      return res.status(locked.status || 400).json({
        success: false,
        message: locked.error,
        already_processed: Boolean(locked.already_processed),
        code: locked.code || undefined,
        processed_by: locked.processed_by || undefined,
      });
    }
    const row = locked.row;

    const paymentType = String(row.payment_type || "").toLowerCase();
    const mixedSplit = workflowCollectsAsSplit(row);
    if (paymentType !== "credit_split" && !mixedSplit) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Only mixed Cash / Transfer / Credit / Deposit invoices can send a remainder to credit",
      });
    }
    if (
      row.status !== "awaiting_cashier_confirm" &&
      row.status !== "awaiting_payment"
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Invoice is not awaiting collection (status: ${row.status})`,
      });
    }

    const amountDue = Number(row.amount) || 0;
    const progress = getSplitCollectionProgress(row.history);
    const unpaid = Number(
      (
        amountDue -
        (progress.collected_total || 0) -
        (progress.credit_allocated || 0)
      ).toFixed(2),
    );
    if (unpaid <= 0.05) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Nothing left on credit — cash/transfer already covers the invoice",
      });
    }

    const requested = toMoney(req.body?.credit_amount ?? req.body?.amount);
    let creditAmount = requested > 0.05 ? requested : unpaid;
    creditAmount = Number(Math.min(Math.max(creditAmount, 0), unpaid).toFixed(2));
    if (creditAmount <= 0.05) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Enter a credit amount greater than zero",
      });
    }
    const leftover = Number((unpaid - creditAmount).toFixed(2));

    const limitErr = await assertCreditLimitMessage(
      facilityId,
      row.customer_no,
      {
        extraAmount: creditAmount,
        excludeInvoiceRef: row.sale_code,
      },
    );
    if (limitErr) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: limitErr,
      });
    }

    const cashCollected = progress.cash || 0;
    const transferCollected = progress.transfer || 0;
    row.updated_by = updated_by || row.updated_by;

    if (leftover > 0.05) {
      setWorkflowHistory(
        row,
        pushHistory(
          row.history,
          row.status,
          updated_by,
          note ||
            `Credit ₦${creditAmount.toFixed(2)} set — ₦${leftover.toFixed(2)} still to collect as cash/transfer`,
          { credit_allocation: { amount: creditAmount } },
        ),
      );
      await persistLockedWorkflow(row, transaction);
      await transaction.commit();
      return res.json({
        success: true,
        allocated: true,
        last_pay: false,
        message: `Credit ₦${creditAmount.toFixed(2)} saved. Remaining ₦${leftover.toFixed(2)} — collect the next portion, last payment opens print`,
        results: {
          ...row.toJSON(),
          status_color: stageMeta(row.status)?.color || "amber",
          next_status: nextStageFor(row.status, row.payment_type),
          split_progress: buildSplitProgressForRow(row.toJSON()),
          credit_amount: creditAmount,
          leftover,
          remaining: leftover,
        },
      });
    }

    row.amount = creditAmount;
    row.payment_type = "credit";
    row.status = "awaiting_credit_approval";
    const noteText =
      cashCollected <= 0.05 && transferCollected <= 0.05
        ? `₦${creditAmount.toFixed(2)} confirmed as Credit — awaiting Credit Approval`
        : `Cash ₦${cashCollected.toFixed(2)} + Transfer ₦${transferCollected.toFixed(2)} collected; Credit ₦${creditAmount.toFixed(2)} sent to Credit Approval`;
    setWorkflowHistory(
      row,
      pushHistory(
        row.history,
        "awaiting_credit_approval",
        updated_by,
        note || noteText,
        {
          credit_remainder: {
            from: "credit_split",
            original_amount: amountDue,
            cash_collected: cashCollected,
            transfer_collected: transferCollected,
            remainder: creditAmount,
            credit: creditAmount,
          },
        },
      ),
    );
    await persistLockedWorkflow(row, transaction);
    await transaction.commit();

    fireSaleWorkflowMail(row, updated_by);

    return res.json({
      success: true,
      last_pay: true,
      message:
        cashCollected <= 0.05 && transferCollected <= 0.05
          ? `₦${creditAmount.toFixed(2)} confirmed as Credit for ${saleCode} — approve on Credit tab`
          : `Credit ₦${creditAmount.toFixed(2)} sent to Credit Approval for ${saleCode}`,
      results: {
        ...row.toJSON(),
        status_color: stageMeta(row.status)?.color || "amber",
        next_status: nextStageFor(row.status, row.payment_type),
        remaining: 0,
        split_progress: {
          ...progress,
          credit: creditAmount,
          original_amount: amountDue,
        },
      },
    });
  } catch (err) {
    await transaction.rollback();
    console.error("sendCreditRemainder:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to send credit remainder",
    });
  }
};

exports.listSaleFulfillments = async (req, res) => {
  try {
    const { facilityId, saleCode, branchId, status } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }
    if (!db.SaleFulfillment) {
      return res.status(500).json({
        success: false,
        message: "SaleFulfillment model not loaded",
      });
    }

    const where = { facility_id: facilityId };
    if (saleCode) where.sale_code = saleCode;
    if (branchId && branchId !== "all") {
      const bid = parseInt(branchId, 10);
      if (Number.isFinite(bid)) where.branch_id = bid;
    }
    if (status) {
      where.status = String(status).includes(",")
        ? { [Op.in]: String(status).split(",").map((s) => s.trim()) }
        : status;
    }

    // When listing for a sale at separation, ensure packs exist (skip pre-credit)
    if (saleCode) {
      let allowEnsure = true;
      if (db.SaleWorkflow) {
        const workflow = await db.SaleWorkflow.findOne({
          where: { facility_id: facilityId, sale_code: saleCode },
          attributes: ["status", "payment_type"],
        });
        if (
          workflow &&
          workflow.status === "awaiting_credit_approval" &&
          String(workflow.payment_type || "").toLowerCase() === "credit"
        ) {
          allowEnsure = false;
        }
      }
      if (allowEnsure) {
        await ensureSaleFulfillments({
          facilityId,
          saleCode,
          createdBy: req.query.userId || null,
        });
      }
    }

    const rows = await db.SaleFulfillment.findAll({
      where,
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
      order: [
        ["branch_id", "ASC"],
        ["updated_at", "DESC"],
      ],
      limit: 300,
    });

    const results = await enrichFulfillments(rows);
    return res.json({ success: true, results, count: results.length });
  } catch (err) {
    console.error("listSaleFulfillments:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to list fulfillments",
    });
  }
};

exports.getSaleFulfillment = async (req, res) => {
  try {
    const { facilityId, packCode, id } = req.query;
    if (!facilityId || (!packCode && !id)) {
      return res.status(400).json({
        success: false,
        message: "facilityId and packCode (or id) are required",
      });
    }
    const where = { facility_id: facilityId };
    if (id) where.id = id;
    if (packCode) where.pack_code = packCode;

    const row = await db.SaleFulfillment.findOne({
      where,
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
    });
    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Fulfillment pack not found",
      });
    }
    const [enriched] = await enrichFulfillments([row]);
    return res.json({ success: true, results: enriched });
  } catch (err) {
    console.error("getSaleFulfillment:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to get fulfillment",
    });
  }
};

function goodsIssueAlreadyPrinted(history) {
  return normalizeHistory(history).some(
    (entry) => entry?.print_document === "goods_issue",
  );
}

/**
 * Print all branch packs and send the sale to warehouse.
 * The row must already be loaded inside `transaction`.
 */
async function releaseSaleToWarehouse(row, { updated_by, note, transaction }) {
  const facilityId = row.facility_id;
  const saleCode = row.sale_code;
  const pendingMode = getPendingPaymentMode(row.history);
  const parkedOnModeSwitch =
    row.status === "awaiting_payment_mode_approval" &&
    isSeparationQueueStatus(pendingMode?.previous_status);
  if (WAREHOUSE_VISIBLE_STATUSES.has(String(row.status || ""))) {
    const fulfillments = db.SaleFulfillment
      ? await db.SaleFulfillment.findAll({
          where: { facility_id: facilityId, sale_code: saleCode },
          include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
          transaction,
        })
      : [];
    return {
      ok: true,
      alreadyReleased: true,
      row,
      fulfillments,
      branchCount: fulfillments.length,
    };
  }
  if (
    !SEPARATION_QUEUE_STATUSES.includes(row.status) &&
    !parkedOnModeSwitch
  ) {
    return {
      ok: false,
      status: 400,
      message: `Sale must be in separation (current: ${row.status})`,
    };
  }

  if (
    String(row.payment_type || "")
      .toLowerCase()
      .trim() === "credit" &&
    row.status !== "credit_approved" &&
    row.status !== "invoice_separation" &&
    row.status !== "final_invoice" &&
    !normalizeHistory(row.history).some(
      (h) => String(h?.status || "") === "credit_approved",
    )
  ) {
    return {
      ok: false,
      status: 400,
      message:
        "Credit approval is required at Verification Points before Invoice Separation",
    };
  }

  let fulfillments = await ensureSaleFulfillments(
    {
      facilityId,
      saleCode,
      createdBy: updated_by,
    },
    transaction,
  );

  if (!fulfillments.length && db.SaleFulfillment) {
    fulfillments = await db.SaleFulfillment.findAll({
      where: { facility_id: facilityId, sale_code: saleCode },
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
      transaction,
    });
  }

  if (!fulfillments.length) {
    return {
      ok: false,
      status: 400,
      message:
        "No branch lines found for this invoice. Cannot create branch copies.",
    };
  }

  if (
    row.status === "payment_confirmed" ||
    row.status === "credit_approved" ||
    parkedOnModeSwitch
  ) {
    row.status = "invoice_separation";
    row.history = pushHistory(
      row.history,
      "invoice_separation",
      updated_by,
      parkedOnModeSwitch
        ? "Ready for invoice separation by branch (payment already collected)"
        : "Ready for invoice separation by branch",
    );
  }

  const now = new Date();
  for (const pack of fulfillments) {
    if (String(pack.status || "").toLowerCase() === "collected") continue;
    if (pack.status === "pending") {
      pack.status = "printed";
    }
    pack.printed_at = pack.printed_at || now;
    pack.updated_by = updated_by || pack.updated_by;
    await pack.save({ transaction });
  }

  const branchCount = fulfillments.length;
  const separatedBy = updated_by || null;
  row.history = pushHistory(
    row.history,
    "final_invoice",
    updated_by,
    note ||
      `Invoice separated into ${branchCount} branch cop${
        branchCount === 1 ? "y" : "ies"
      }`,
    { separated_by: separatedBy },
  );
  row.status = "warehouse_picking";
  row.history = pushHistory(
    row.history,
    "warehouse_picking",
    updated_by,
    "Branch invoice copies ready for warehouse collection",
    { separated_by: separatedBy },
  );
  row.updated_by = updated_by || row.updated_by;
  await persistLockedWorkflow(row, transaction);

  return {
    ok: true,
    row,
    fulfillments,
    branchCount,
  };
}

/**
 * A goods issue note was recorded, but the sale was left on Invoice Separation
 * and its branch copy stayed visible on Warehouse Requests.
 */
async function releaseWarehouseIfGoodsIssuePrinted(row, updatedBy) {
  if (!row || !goodsIssueAlreadyPrinted(row.history)) return row;
  const pendingMode = getPendingPaymentMode(row.history);
  const parkedOnModeSwitch =
    row.status === "awaiting_payment_mode_approval" &&
    isSeparationQueueStatus(pendingMode?.previous_status);
  if (
    !SEPARATION_QUEUE_STATUSES.includes(row.status) &&
    !parkedOnModeSwitch
  ) {
    return row;
  }

  const transaction = await db.sequelize.transaction();
  try {
    const locked = await db.SaleWorkflow.findOne({
      where: { facility_id: row.facility_id, sale_code: row.sale_code },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!locked || !goodsIssueAlreadyPrinted(locked.history)) {
      await transaction.rollback();
      return row;
    }
    const released = await releaseSaleToWarehouse(locked, {
      updated_by: updatedBy,
      note: "Goods issue note already printed — sent to warehouse",
      transaction,
    });
    if (!released.ok) {
      await transaction.rollback();
      return row;
    }
    await transaction.commit();
    return released.row;
  } catch (err) {
    await transaction.rollback();
    console.error("releaseWarehouseIfGoodsIssuePrinted:", err);
    return row;
  }
}

/**
 * Mark invoice separated: print all branch packs and send sale to warehouse.
 * Creates one fulfillment pack (invoice copy) per branch from stock lines.
 */
exports.completeSeparation = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const { facilityId, saleCode, updated_by, note } = req.body || {};
    if (!facilityId || !saleCode) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "facilityId and saleCode are required",
      });
    }

    const row = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: saleCode },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Workflow not found",
      });
    }

    const released = await releaseSaleToWarehouse(row, {
      updated_by,
      note,
      transaction,
    });
    if (!released.ok) {
      await transaction.rollback();
      return res.status(released.status || 400).json({
        success: false,
        message: released.message,
      });
    }

    await transaction.commit();

    if (!released.alreadyReleased) {
      fireSaleWorkflowMail(released.row, updated_by);
    }

    const enriched = await enrichFulfillments(released.fulfillments);
    const branchCount = released.branchCount;
    return res.json({
      success: true,
      message: `Separated into ${branchCount} branch invoice cop${
        branchCount === 1 ? "y" : "ies"
      } — sent to warehouse`,
      results: {
        ...released.row.toJSON(),
        status_color: stageMeta(released.row.status)?.color || "slate",
        next_status: nextStageFor(
          released.row.status,
          released.row.payment_type,
        ),
        fulfillments: enriched,
      },
    });
  } catch (err) {
    await transaction.rollback();
    console.error("completeSeparation:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to complete separation",
    });
  }
};

const SUPERUSER_KEYS = ["Administrator", "Super Administrator", "Admin"];
const REPRINT_GOODS_ISSUE_PRIVILEGE = "Reprint Goods Issue Note";
const SPECIAL_INVOICE_TREATMENT_PRIVILEGE = "Special Invoice Treatment";
const WAREHOUSE_COLLECT_PRIVILEGES = [
  "Warehouse Collection",
  "Warehouse Requests",
];
const WAREHOUSE_HISTORY_PRIVILEGE = "Warehouse Collection History";
const COLLECT_PRIVILEGE_MESSAGE =
  "Warehouse goods must be collected by warehouse staff assigned to that store.";

function parseFuncList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || "").trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

async function userHasMembershipPrivileges(facilityId, userId, privilegeKeys) {
  const uid = String(userId || "").trim();
  const keys = Array.isArray(privilegeKeys)
    ? privilegeKeys.map((item) => String(item || "").trim()).filter(Boolean)
    : privilegeKeys
      ? [String(privilegeKeys).trim()]
      : [];
  if (!facilityId || !uid || !keys.length) return false;
  try {
    const bizRows = await db.sequelize.query(
      `SELECT business_admin FROM business WHERE id = :facilityId LIMIT 1`,
      {
        replacements: { facilityId },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    if (String(bizRows[0]?.business_admin || "") === uid) return true;

    const memRows = await db.sequelize.query(
      `SELECT functionalities, role
       FROM membership
       WHERE business_id = :facilityId
         AND user_id = :userId
       LIMIT 1`,
      {
        replacements: { facilityId, userId: uid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    const funcs = parseFuncList(memRows[0]?.functionalities);
    const role = String(memRows[0]?.role || "");
    if (SUPERUSER_KEYS.some((key) => funcs.includes(key) || role === key)) {
      return true;
    }
    return keys.some((key) => funcs.includes(key));
  } catch (err) {
    console.warn("userHasMembershipPrivileges:", err.message);
    return false;
  }
}

async function userCanReprintGoodsIssue(facilityId, userId) {
  return userHasMembershipPrivileges(facilityId, userId, [
    REPRINT_GOODS_ISSUE_PRIVILEGE,
  ]);
}

const OFFICE_COLLECT_ROLES = new Set([
  "c.e.o",
  "ceo",
  "admin",
  "administrator",
  "super administrator",
]);

// Ashiru Ali Mohammed (C.E.O) keeps warehouse collection on his own login.
const OFFICE_COLLECT_OVERRIDE_USER_IDS = new Set(["USER-73"]);

function isOfficeCollectRole(role) {
  return OFFICE_COLLECT_ROLES.has(
    String(role || "")
      .trim()
      .toLowerCase(),
  );
}

function isOfficeCollectOverride(userId) {
  return OFFICE_COLLECT_OVERRIDE_USER_IDS.has(String(userId || "").trim());
}

async function userCanCollectWarehouse(facilityId, userId) {
  const uid = String(userId || "").trim();
  if (!facilityId || !uid) return false;
  try {
    const officeOverride = isOfficeCollectOverride(uid);
    const bizRows = await db.sequelize.query(
      `SELECT business_admin FROM business WHERE id = :facilityId LIMIT 1`,
      {
        replacements: { facilityId },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    // Office / owner accounts may view warehouse work, but collection
    // must be marked by the warehouse staff who issued the goods.
    if (
      !officeOverride &&
      String(bizRows[0]?.business_admin || "") === uid
    ) {
      return false;
    }

    const userRows = await db.sequelize.query(
      `SELECT role FROM users WHERE id = :userId LIMIT 1`,
      {
        replacements: { userId: uid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    if (!officeOverride && isOfficeCollectRole(userRows[0]?.role)) return false;

    const memRows = await db.sequelize.query(
      `SELECT functionalities, role
       FROM membership
       WHERE business_id = :facilityId
         AND user_id = :userId
       LIMIT 1`,
      {
        replacements: { facilityId, userId: uid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    if (!officeOverride && isOfficeCollectRole(memRows[0]?.role)) return false;
    const funcs = parseFuncList(memRows[0]?.functionalities);
    return WAREHOUSE_COLLECT_PRIVILEGES.some((key) => funcs.includes(key));
  } catch (err) {
    console.warn("userCanCollectWarehouse:", err.message);
    return false;
  }
}

async function userCanViewWarehouseRequests(facilityId, userId) {
  return userHasMembershipPrivileges(facilityId, userId, [
    ...WAREHOUSE_COLLECT_PRIVILEGES,
    WAREHOUSE_HISTORY_PRIVILEGE,
  ]);
}

exports.recordDocumentPrint = async (req, res) => {
  let transaction;
  try {
    const { facilityId, saleCode, document, updated_by } = req.body || {};
    const code = String(saleCode || "").trim();
    const doc =
      String(document || "invoice").trim().toLowerCase() === "goods_issue"
        ? "goods_issue"
        : "invoice";
    if (!facilityId || !code) {
      return res.status(400).json({
        success: false,
        message: "facilityId and saleCode are required",
      });
    }
    if (!db.SaleWorkflow) {
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }
    transaction = await db.sequelize.transaction();
    const row = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: code },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Workflow not found",
      });
    }
    const actor = updated_by || req.user?.id;
    const prior = normalizeHistory(row.history).filter(
      (entry) => entry?.print_document === doc,
    ).length;
    const nextCount = prior + 1;
    row.history = pushHistory(
      row.history,
      row.status,
      actor,
      doc === "goods_issue"
        ? `Goods issue note printed (${nextCount})`
        : `Sales invoice printed (${nextCount})`,
      { print_document: doc, print_count: nextCount },
    );
    row.updated_by = actor || row.updated_by;
    let released = null;
    if (doc === "goods_issue") {
      released = await releaseSaleToWarehouse(row, {
        updated_by: actor,
        note: `Goods issue note printed (${nextCount}) — sent to warehouse`,
        transaction,
      });
      if (!released.ok && released.status !== 400) {
        await transaction.rollback();
        return res.status(released.status || 400).json({
          success: false,
          message: released.message,
        });
      }
    }
    if (!released?.ok || released.alreadyReleased) {
      await persistLockedWorkflow(row, transaction);
    }
    await transaction.commit();
    if (released?.ok && !released.alreadyReleased) {
      fireSaleWorkflowMail(released.row, actor);
    }
    const saved = normalizeHistory((released?.row || row).history);
    const invoicePrintCount = saved.filter(
      (entry) => entry?.print_document === "invoice",
    ).length;
    const goodsIssuePrintCount = saved.filter(
      (entry) => entry?.print_document === "goods_issue",
    ).length;
    return res.json({
      success: true,
      invoice_printed: invoicePrintCount > 0,
      goods_issue_printed: goodsIssuePrintCount > 0,
      invoice_print_count: invoicePrintCount,
      goods_issue_print_count: goodsIssuePrintCount,
    });
  } catch (err) {
    if (transaction) await transaction.rollback();
    console.error("recordDocumentPrint:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to record print",
    });
  }
};

exports.markFulfillmentPrinted = async (req, res) => {
  try {
    const { facilityId, packCode, id, updated_by } = req.body || {};
    if (!facilityId || (!packCode && !id)) {
      return res.status(400).json({
        success: false,
        message: "facilityId and packCode (or id) are required",
      });
    }
    const where = { facility_id: facilityId };
    if (id) where.id = id;
    if (packCode) where.pack_code = packCode;

    const row = await db.SaleFulfillment.findOne({ where });
    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Fulfillment pack not found",
      });
    }

    const actor = updated_by || req.user?.id;
    const status = String(row.status || "").toLowerCase();
    const isCollected = status === "collected";
    const alreadyPrinted =
      Boolean(row.printed_at) ||
      ["printed", "collecting", "collected"].includes(status);
    if (alreadyPrinted) {
      const allowed = await userCanReprintGoodsIssue(facilityId, actor);
      if (!allowed) {
        const sameOriginalPrinter = sameActorId(row.updated_by, actor);
        if (isCollected || !sameOriginalPrinter) {
          return res.status(403).json({
            success: false,
            message:
              "This Goods Issue Note is already printed. Reprint requires permission.",
          });
        }
      }
      if (isCollected) {
        const full = await db.SaleFulfillment.findByPk(row.id, {
          include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
        });
        const [enriched] = await enrichFulfillments([full]);
        return res.json({
          success: true,
          message: "Pack marked as printed",
          results: enriched,
        });
      }
    }

    if (status === "pending") {
      row.status = "printed";
    }
    row.printed_at = row.printed_at || new Date();
    if (status !== "collecting") {
      row.updated_by = actor || row.updated_by;
    }
    await row.save();

    const full = await db.SaleFulfillment.findByPk(row.id, {
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
    });
    const [enriched] = await enrichFulfillments([full]);
    return res.json({
      success: true,
      message: "Pack marked as printed",
      results: enriched,
    });
  } catch (err) {
    console.error("markFulfillmentPrinted:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to mark printed",
    });
  }
};

exports.markFulfillmentCollected = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      packCode,
      id,
      lineIds,
      collectAll,
      updated_by,
    } = req.body || {};

    if (!facilityId || (!packCode && !id)) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "facilityId and packCode (or id) are required",
      });
    }

    const collectorId = updated_by || req.user?.id || req.query?.userId;
    const canCollect = await userCanCollectWarehouse(facilityId, collectorId);
    if (!canCollect) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: COLLECT_PRIVILEGE_MESSAGE,
      });
    }

    const where = { facility_id: facilityId };
    if (id) where.id = id;
    if (packCode) where.pack_code = packCode;

    const row = await db.SaleFulfillment.findOne({
      where,
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "Fulfillment pack not found",
      });
    }
    row.lines = await db.SaleFulfillmentLine.findAll({
      where: { fulfillment_id: row.id },
      transaction,
    });

    const assigned = await assignedWarehouseIds(collectorId, facilityId);
    if (
      !assigned.length ||
      !assigned.includes(parseInt(row.branch_id, 10))
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message:
          "You can collect only invoices for a warehouse assigned to you",
      });
    }

    const saleWorkflow = await db.SaleWorkflow.findOne({
      where: { facility_id: facilityId, sale_code: row.sale_code },
      transaction,
    });
    const wfStatus = String(saleWorkflow?.status || "");
    if (!WAREHOUSE_COLLECT_STATUSES.includes(wfStatus)) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "This pack is not ready for warehouse collection until Invoice Separation is completed",
      });
    }

    if (collectorBlockedBySeparator(saleWorkflow?.history, collectorId)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: SEPARATOR_CANNOT_COLLECT_MESSAGE,
      });
    }

    if (String(row.status || "").toLowerCase() === "collected") {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "This branch invoice is already collected",
      });
    }

    const lines = row.lines || [];
    const targetIds = Array.isArray(lineIds)
      ? lineIds.map((x) => Number(x))
      : [];

    for (const line of lines) {
      const shouldCollect = collectAll
        ? true
        : targetIds.length > 0
          ? targetIds.includes(Number(line.id))
          : false;
      if (shouldCollect) {
        line.qty_collected = Number(line.qty || 0);
        await line.save({ transaction });
      }
    }

    const refreshed = await db.SaleFulfillmentLine.findAll({
      where: { fulfillment_id: row.id },
      transaction,
    });
    const collectable = refreshed.filter((l) => Number(l.qty || 0) > 0.0001);
    const allDone =
      collectable.length > 0 &&
      collectable.every(
        (l) => Number(l.qty_collected || 0) >= Number(l.qty || 0),
      );
    const anyDone = refreshed.some((l) => Number(l.qty_collected || 0) > 0);

    if (allDone) {
      row.status = "collected";
      row.collected_at = new Date();
    } else if (anyDone) {
      row.status = "collecting";
    }
    row.updated_by = updated_by || row.updated_by;
    await row.save({ transaction });

    const workflow = await maybeAdvanceAfterAllCollected({
      facilityId,
      saleCode: row.sale_code,
      updatedBy: updated_by,
      transaction,
    });

    await transaction.commit();

    if (workflow) fireSaleWorkflowMail(workflow, updated_by);

    const full = await db.SaleFulfillment.findByPk(row.id, {
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
    });
    const [enriched] = await enrichFulfillments([full]);

    return res.json({
      success: true,
      message: allDone ? "Pack fully collected" : "Collection updated",
      results: enriched,
      workflow: workflow
        ? {
            sale_code: workflow.sale_code,
            status: workflow.status,
            status_color: stageMeta(workflow.status)?.color,
            next_status: nextStageFor(
              workflow.status,
              workflow.payment_type,
            ),
          }
        : null,
    });
  } catch (err) {
    await transaction.rollback();
    console.error("markFulfillmentCollected:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to mark collected",
    });
  }
};

exports.listWarehouseRequests = async (req, res) => {
  try {
    const { facilityId, branchId, userId } = req.query;
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }

    const actorId = userId || req.user?.id;
    const canView = await userCanViewWarehouseRequests(facilityId, actorId);
    if (!canView) {
      return res.status(403).json({
        success: false,
        message: COLLECT_PRIVILEGE_MESSAGE,
      });
    }
    const canCollect = await userCanCollectWarehouse(facilityId, actorId);
    const scopedBranchIds = await warehouseScopeBranchIds({
      facilityId,
      userId: actorId,
      branchIdQuery: branchId,
    });
    const assigned = await assignedWarehouseIds(
      userId || req.user?.id,
      facilityId,
    );
    if (assigned.length && !scopedBranchIds.length) {
      return res.json({ success: true, results: [], count: 0 });
    }

    const fulBase = { facility_id: facilityId };
    if (scopedBranchIds.length === 1) {
      fulBase.branch_id = scopedBranchIds[0];
    } else if (scopedBranchIds.length > 1) {
      fulBase.branch_id = { [Op.in]: scopedBranchIds };
    }

    if (String(req.query.countOnly || "") === "1") {
      const eq = (a, b) => `${a} = ${b}`;
      const replacements = { facilityId: String(facilityId) };
      let branchSql = "";
      if (scopedBranchIds.length === 1) {
        branchSql = "AND sf.branch_id = :branchId";
        replacements.branchId = scopedBranchIds[0];
      } else if (scopedBranchIds.length > 1) {
        const names = scopedBranchIds.map((id, index) => {
          const key = `branch${index}`;
          replacements[key] = id;
          return `:${key}`;
        });
        branchSql = `AND sf.branch_id IN (${names.join(", ")})`;
      }
      const [row] = await db.sequelize.query(
        `SELECT COUNT(*) AS n
         FROM sale_fulfillments sf
         INNER JOIN sale_workflows sw
           ON ${eq("sw.facility_id", "sf.facility_id")}
          AND ${eq("sw.sale_code", "sf.sale_code")}
         WHERE ${eq("sf.facility_id", ":facilityId")}
           AND sf.status <> 'collected'
           AND sw.status IN ('warehouse_picking', 'dual_signature')
           ${branchSql}`,
        { replacements, type: db.sequelize.QueryTypes.SELECT },
      );
      return res.json({
        success: true,
        count: Number(row?.n) || 0,
        results: [],
      });
    }

    if (String(req.query.historyOnly || "") === "1") {
      const dateParam = String(req.query.historyDate || req.query.date || "").trim();
      const historyDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
        ? dateParam
        : moment().format("YYYY-MM-DD");
      const historyStart = new Date(`${historyDate}T00:00:00.000`);
      const historyEnd = new Date(`${historyDate}T23:59:59.999`);
      const collectedPacks = await db.SaleFulfillment.findAll({
        where: {
          ...fulBase,
          status: "collected",
          [Op.or]: [
            { collected_at: { [Op.between]: [historyStart, historyEnd] } },
            {
              collected_at: null,
              updated_at: { [Op.between]: [historyStart, historyEnd] },
            },
          ],
        },
        include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
        order: [
          ["collected_at", "DESC"],
          ["updated_at", "DESC"],
        ],
        limit: 500,
      });
      const enriched = collectedPacks.length
        ? await enrichFulfillments(collectedPacks)
        : [];
      return res.json({
        success: true,
        results: enriched,
        count: enriched.length,
        history_date: historyDate,
      });
    }

    const lookupCode = normalizeSaleCode(req.query.saleCode);
    if (lookupCode) {
      const saleCandidates = [lookupCode];
      if (/^\d+$/.test(lookupCode)) saleCandidates.push(`INV-${lookupCode}`);

      let packs = await db.SaleFulfillment.findAll({
        where: {
          ...fulBase,
          [Op.or]: [
            { sale_code: { [Op.in]: saleCandidates } },
            { pack_code: lookupCode },
          ],
        },
        include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
        order: [["branch_id", "ASC"]],
      });

      let workflow = null;
      const knownSaleCode = packs[0]?.sale_code;
      if (knownSaleCode && db.SaleWorkflow) {
        workflow = await db.SaleWorkflow.findOne({
          where: { facility_id: facilityId, sale_code: knownSaleCode },
        });
      } else if (db.SaleWorkflow) {
        const matches = await db.SaleWorkflow.findAll({
          where: {
            facility_id: facilityId,
            sale_code: { [Op.in]: saleCandidates },
          },
          limit: 5,
        });
        workflow =
          matches.find((item) => saleCodesMatch(item.sale_code, lookupCode)) ||
          matches.find((item) =>
            saleCodesMatch(item.sale_code, `INV-${lookupCode}`),
          ) ||
          null;
        if (workflow && String(workflow.status) === "warehouse_picking") {
          await ensureSaleFulfillments({
            facilityId,
            saleCode: workflow.sale_code,
          });
          packs = await db.SaleFulfillment.findAll({
            where: { ...fulBase, sale_code: workflow.sale_code },
            include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
            order: [["branch_id", "ASC"]],
          });
        }
      }

      // While typing, a prefix may belong to a different, longer invoice.
      if (!packs.length && !workflow && req.query.exactOnly !== "1") {
        const prefix = invoiceNumberPrefix(lookupCode);
        if (prefix && db.SaleWorkflow) {
          const matches = await db.SaleWorkflow.findAll({
            where: {
              facility_id: facilityId,
              sale_code: { [Op.like]: `${prefix}%` },
            },
            limit: 8,
          });
          if (matches.length === 1) {
            workflow = matches[0];
          } else if (matches.length > 1) {
            return res.status(404).json({
              success: false,
              message: `Several invoices start with ${prefix}. Scan the full number: ${matches
                .map((item) => item.sale_code)
                .join(", ")}.`,
            });
          }
        }
      }

      if (!packs.length && workflow?.sale_code) {
        const anywhere = await db.SaleFulfillment.findAll({
          where: { facility_id: facilityId, sale_code: workflow.sale_code },
          include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
          order: [["branch_id", "ASC"]],
        });
        const allowed = new Set(scopedBranchIds.map((id) => Number(id)));
        const here = allowed.size
          ? anywhere.filter((pack) => allowed.has(Number(pack.branch_id)))
          : anywhere;
        if (here.length) {
          packs = here;
        } else if (anywhere.length && allowed.size) {
          const named = await enrichFulfillments(anywhere);
          const stores = [...new Set(named.map((pack) => pack.branch_name))];
          return res.status(404).json({
            success: false,
            message: `${workflow.sale_code} is at ${stores.join(", ")}, not this warehouse.`,
          });
        } else if (String(workflow.status) === "warehouse_picking") {
          await ensureSaleFulfillments({
            facilityId,
            saleCode: workflow.sale_code,
          });
          packs = await db.SaleFulfillment.findAll({
            where: { ...fulBase, sale_code: workflow.sale_code },
            include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
            order: [["branch_id", "ASC"]],
          });
        }
      }

      const statusBeforeRelease = String(workflow?.status || "");
      if (workflow) {
        workflow = await releaseWarehouseIfGoodsIssuePrinted(
          workflow,
          req.query.userId || req.user?.id,
        );
      }
      if (
        workflow?.sale_code &&
        String(workflow.status || "") !== statusBeforeRelease &&
        WAREHOUSE_VISIBLE_STATUSES.has(String(workflow.status || ""))
      ) {
        packs = await db.SaleFulfillment.findAll({
          where: { ...fulBase, sale_code: workflow.sale_code },
          include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
          order: [["branch_id", "ASC"]],
        });
      }

      const visibleStatus = String(workflow?.status || "");
      if (!packs.length || !WAREHOUSE_VISIBLE_STATUSES.has(visibleStatus)) {
        const statusLabel = workflow
          ? stageMeta(workflow.status)?.label || workflow.status
          : null;
        const code = workflow?.sale_code || lookupCode;
        return res.status(404).json({
          success: false,
          message: statusLabel
            ? isSeparationQueueStatus(visibleStatus)
              ? `${code} is still at ${statusLabel}. It shows on Warehouse Requests after Invoice Separation.`
              : `${code} is not ready for warehouse collection (${statusLabel}).`
            : "No warehouse invoice found for that number.",
        });
      }

      const enriched = await enrichFulfillments(packs);
      const plain = workflow?.toJSON ? workflow.toJSON() : workflow;
      const workflowView = plain
        ? {
            ...plain,
            status_label: stageMeta(plain.status)?.label || plain.status,
            status_color: stageMeta(plain.status)?.color || "slate",
          }
        : null;
      return res.json({
        success: true,
        results: enriched.map((pack) =>
          withCollectorDuty(
            { ...pack, workflow: workflowView },
            plain,
            actorId,
            canCollect,
          ),
        ),
        count: enriched.length,
      });
    }

    const workflowWhere = {
      facility_id: facilityId,
      status: {
        [Op.in]: [
          "warehouse_picking",
          "dual_signature",
          "goods_released",
          "completed",
        ],
      },
    };

    const workflows = await db.SaleWorkflow.findAll({
      where: workflowWhere,
      order: [["updated_at", "DESC"]],
      limit: 400,
    });

    const pickingCodes = workflows
      .filter((w) => String(w.status) === "warehouse_picking")
      .map((w) => w.sale_code);
    for (const code of pickingCodes) {
      await ensureSaleFulfillments({
        facilityId,
        saleCode: code,
      });
    }

    const pendingSaleCodes = workflows
      .filter((w) => WAREHOUSE_COLLECT_STATUSES.includes(String(w.status)))
      .map((w) => w.sale_code);

    const pendingPacks = pendingSaleCodes.length
      ? await db.SaleFulfillment.findAll({
          where: {
            ...fulBase,
            status: { [Op.ne]: "collected" },
            sale_code: { [Op.in]: pendingSaleCodes },
          },
          include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
          order: [["updated_at", "DESC"]],
          limit: 200,
        })
      : [];
    const dateParam = String(req.query.historyDate || req.query.date || "").trim();
    const historyDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? dateParam
      : moment().format("YYYY-MM-DD");
    const historyStart = new Date(`${historyDate}T00:00:00.000`);
    const historyEnd = new Date(`${historyDate}T23:59:59.999`);

    const collectedPacks = await db.SaleFulfillment.findAll({
      where: {
        ...fulBase,
        status: "collected",
        [Op.or]: [
          { collected_at: { [Op.between]: [historyStart, historyEnd] } },
          {
            collected_at: null,
            updated_at: { [Op.between]: [historyStart, historyEnd] },
          },
        ],
      },
      include: [{ model: db.SaleFulfillmentLine, as: "lines" }],
      order: [
        ["collected_at", "DESC"],
        ["updated_at", "DESC"],
      ],
      limit: 500,
    });

    const packs = [...pendingPacks, ...collectedPacks];
    const saleCodes = [
      ...new Set(packs.map((p) => p.sale_code).filter(Boolean)),
    ];
    let extraWorkflows = [];
    if (saleCodes.length) {
      extraWorkflows = await db.SaleWorkflow.findAll({
        where: { facility_id: facilityId, sale_code: { [Op.in]: saleCodes } },
      });
    }

    const enriched = packs.length ? await enrichFulfillments(packs) : [];
    const wfByCode = new Map();
    for (const w of [...workflows, ...extraWorkflows]) {
      const plain = w.toJSON ? w.toJSON() : w;
      wfByCode.set(plain.sale_code, {
        ...plain,
        status_label: stageMeta(plain.status)?.label || plain.status,
        status_color: stageMeta(plain.status)?.color || "slate",
      });
    }

    const results = enriched.map((p) => {
      const workflow = wfByCode.get(p.sale_code) || null;
      return withCollectorDuty({ ...p, workflow }, workflow, actorId, canCollect);
    });

    return res.json({
      success: true,
      results,
      count: results.length,
      history_date: historyDate,
    });
  } catch (err) {
    console.error("listWarehouseRequests:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to list warehouse requests",
    });
  }
};

const SPECIAL_TREATMENT_TYPES = [
  "cash",
  "transfer",
  "split",
  "credit",
  "credit_split",
  "deposit",
  "card",
  "warehouse",
];

const SPECIAL_TREATMENT_ACTIONS = new Set(["switch", "separation", "credit"]);

function unpaidRemainingOnWorkflow(row) {
  const amountDue = Number(row.amount) || 0;
  const progress = getSplitCollectionProgress(row.history);
  return Number(
    Math.max(0, amountDue - (progress.collected_total || 0)).toFixed(2),
  );
}

async function sendWorkflowToSeparation(
  row,
  { facilityId, updated_by, note },
  transaction,
) {
  const statusNorm = String(row.status || "").toLowerCase();
  if (["reversed", "cancelled"].includes(statusNorm)) {
    return {
      changed: false,
      skipped: true,
      reason: "Reversed invoices cannot go to separation",
    };
  }
  if (
    POST_COLLECTION_STATUSES.has(statusNorm) &&
    statusNorm !== "payment_confirmed"
  ) {
    return {
      changed: false,
      skipped: true,
      reason: "Invoice is already past collection",
    };
  }
  if (statusNorm === "invoice_separation") {
    return { changed: false, skipped: false };
  }
  row.status = "invoice_separation";
  row.hold_overnight = false;
  row.history = pushHistory(
    row.history,
    "invoice_separation",
    updated_by,
    note || "Special treatment — sent to Invoice Separation",
  );
  row.updated_by = updated_by || row.updated_by;
  await ensureSaleFulfillments(
    {
      facilityId,
      saleCode: row.sale_code,
      createdBy: updated_by,
    },
    transaction,
  );
  return { changed: true, skipped: false };
}

async function sendWorkflowRemainingToCredit(
  row,
  { facilityId, updated_by, note },
  transaction,
) {
  const statusNorm = String(row.status || "").toLowerCase();
  if (
    ["reversed", "cancelled"].includes(statusNorm) ||
    POST_COLLECTION_STATUSES.has(statusNorm)
  ) {
    return {
      changed: false,
      skipped: true,
      reason: "Invoice is not on Verification Points",
    };
  }
  const unpaid = unpaidRemainingOnWorkflow(row);
  if (unpaid <= 0.05) {
    return {
      changed: false,
      skipped: true,
      reason: "No remaining balance to send to credit",
    };
  }
  const progress = getSplitCollectionProgress(row.history);
  const amountDue = Number(row.amount) || 0;
  const limitErr = await assertCreditLimitMessage(facilityId, row.customer_no, {
    extraAmount: unpaid,
    excludeInvoiceRef: row.sale_code,
  });
  if (limitErr) {
    return { changed: false, skipped: true, reason: limitErr };
  }
  row.amount = unpaid;
  row.payment_type = "credit";
  row.status = "awaiting_credit_approval";
  row.history = pushHistory(
    row.history,
    "awaiting_credit_approval",
    updated_by,
    note || `Remaining ₦${unpaid.toFixed(2)} sent to Credit Approval`,
    {
      credit_remainder: {
        from: "special_treatment",
        original_amount: amountDue,
        cash_collected: progress.cash || 0,
        transfer_collected: progress.transfer || 0,
        card_collected: progress.card || 0,
        remainder: unpaid,
        credit: unpaid,
      },
    },
  );
  row.updated_by = updated_by || row.updated_by;
  return { changed: true, skipped: false, remaining: unpaid };
}

/**
 * Switch payment mode on a sale (Verification Points / special treatment).
 * When requireApproval is true, unpaid sales queue as
 * awaiting_payment_mode_approval. Paid / Invoice Separation sales keep their
 * current status so they stay on the separation queue.
 */
exports.applySpecialInvoiceTreatment = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const {
      facilityId,
      saleCodes,
      paymentType: rawType,
      updated_by,
      note,
      requireApproval = false,
      payment_modes: rawPaymentModes,
      action: rawAction,
      verificationOnly = false,
    } = req.body;

    const action = String(rawAction || "switch")
      .toLowerCase()
      .trim();
    const paymentType = normalizeSpecialPaymentType(rawType);
    const requestedModes = parseModeList(rawPaymentModes);

    const codes = Array.isArray(saleCodes)
      ? [...new Set(saleCodes.map((c) => String(c || "").trim()).filter(Boolean))]
      : [];

    if (!facilityId || !codes.length) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "facilityId and saleCodes are required",
      });
    }
    const actorId = req.user?.id || updated_by;
    const allowed = await userHasMembershipPrivileges(facilityId, actorId, [
      SPECIAL_INVOICE_TREATMENT_PRIVILEGE,
    ]);
    if (!allowed) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "You do not have Special Invoice Treatment permission.",
      });
    }
    if (!SPECIAL_TREATMENT_ACTIONS.has(action)) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "action must be switch, separation, or credit",
      });
    }
    if (
      action === "switch" &&
      !SPECIAL_TREATMENT_TYPES.includes(paymentType)
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "paymentType must be cash, POS, transfer, split, credit, credit_split, deposit, or warehouse",
      });
    }
    if (!db.SaleWorkflow) {
      await transaction.rollback();
      return res.status(500).json({
        success: false,
        message: "SaleWorkflow model not loaded",
      });
    }

    const rows = await db.SaleWorkflow.findAll({
      where: {
        facility_id: facilityId,
        sale_code: { [Op.in]: codes },
      },
      transaction,
    });

    if (!rows.length) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "No matching sales found",
      });
    }

    const updated = [];
    for (const row of rows) {
      const prevType = normalizeSpecialPaymentType(row.payment_type);
      const statusNorm = String(row.status || "").toLowerCase();
      const isPostedOrVoid =
        ["reversed", "cancelled"].includes(statusNorm) ||
        POST_COLLECTION_STATUSES.has(statusNorm) ||
        historyHasPaymentConfirmed(row.history);

      if (verificationOnly && isPostedOrVoid) {
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          changed: false,
          skipped: true,
          reason: "Only invoices still on Verification Points can be treated here",
        });
        continue;
      }

      if (action === "separation") {
        const applied = await sendWorkflowToSeparation(
          row,
          { facilityId, updated_by, note },
          transaction,
        );
        if (applied.skipped) {
          updated.push({
            sale_code: row.sale_code,
            payment_type: row.payment_type,
            status: row.status,
            changed: false,
            skipped: true,
            reason: applied.reason,
          });
          continue;
        }
        if (!applied.changed) {
          updated.push({
            sale_code: row.sale_code,
            payment_type: row.payment_type,
            status: row.status,
            changed: false,
          });
          continue;
        }
        await persistLockedWorkflow(row, transaction);
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          changed: true,
        });
        continue;
      }

      if (action === "credit") {
        const applied = await sendWorkflowRemainingToCredit(
          row,
          { facilityId, updated_by, note },
          transaction,
        );
        if (applied.skipped) {
          updated.push({
            sale_code: row.sale_code,
            payment_type: row.payment_type,
            status: row.status,
            changed: false,
            skipped: true,
            reason: applied.reason,
          });
          continue;
        }
        await persistLockedWorkflow(row, transaction);
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          changed: true,
          remaining: applied.remaining,
        });
        continue;
      }

      if (requireApproval && !isPostedOrVoid) {
        const nextModes = requestedModes.length
          ? requestedModes
          : paymentModesForType(paymentType);
        const currentModes = [
          ...parseModeList(row.payment_modes),
          ...paymentModesFromHistory(normalizeHistory(row.history)),
        ];
        const uniqueCurrent = [...new Set(currentModes.length ? currentModes : paymentModesForType(prevType))];
        if (
          prevType === paymentType &&
          modeListsEqual(nextModes, uniqueCurrent) &&
          !getPendingPaymentMode(row.history)
        ) {
          updated.push({
            sale_code: row.sale_code,
            payment_type: row.payment_type,
            status: row.status,
            changed: false,
          });
          continue;
        }
        const existingPending = getPendingPaymentMode(row.history);
        if (
          existingPending?.to === paymentType &&
          modeListsEqual(existingPending.payment_modes || [], nextModes)
        ) {
          updated.push({
            sale_code: row.sale_code,
            payment_type: row.payment_type,
            status: row.status,
            proposed_payment_type: paymentType,
            changed: false,
          });
          continue;
        }

        const previousStatus =
          row.status === "awaiting_payment_mode_approval"
            ? existingPending?.previous_status || "awaiting_cashier_confirm"
            : row.status;

        row.history = pushHistory(
          row.history,
          "awaiting_payment_mode_approval",
          updated_by,
          note ||
            `Payment mode switch requested: ${prevType || "—"} → ${paymentType}`,
          {
            pending_payment_mode: {
              from: prevType,
              to: paymentType,
              previous_status: previousStatus,
              payment_modes: requestedModes.length
                ? requestedModes
                : paymentModesForType(paymentType),
            },
          },
        );
        // Paid invoices stay on Invoice Separation while the switch awaits
        // approval so they do not disappear from that queue.
        if (isSeparationQueueStatus(previousStatus)) {
          row.status = previousStatus;
        } else {
          row.status = "awaiting_payment_mode_approval";
        }
        row.updated_by = updated_by || row.updated_by;
        await persistLockedWorkflow(row, transaction);
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          proposed_payment_type: paymentType,
          changed: true,
          pending_approval: true,
        });
        continue;
      }

      const applied = await applyPaymentTypeToWorkflow(
        row,
        {
          facilityId,
          paymentType,
          updated_by,
          note,
          paymentModes: requestedModes,
        },
        transaction,
      );
      if (applied.skipped) {
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          changed: false,
          skipped: true,
          reason: applied.reason,
        });
        continue;
      }
      if (!applied.changed) {
        updated.push({
          sale_code: row.sale_code,
          payment_type: row.payment_type,
          status: row.status,
          changed: false,
        });
        continue;
      }
      await persistLockedWorkflow(row, transaction);
      updated.push({
        sale_code: row.sale_code,
        payment_type: row.payment_type,
        status: row.status,
        changed: true,
      });
    }

    await transaction.commit();
    const pendingCount = updated.filter((u) => u.pending_approval).length;
    const appliedCount = updated.filter(
      (u) => u.changed && !u.pending_approval,
    ).length;
    for (const item of updated) {
      if (!item.changed && !item.pending_approval) continue;
      fireSaleWorkflowMail(
        {
          facility_id: facilityId,
          sale_code: item.sale_code,
          status: item.status,
          payment_type: item.payment_type,
        },
        updated_by,
      );
    }
    const successMessage = requireApproval
      ? pendingCount
        ? `Submitted ${pendingCount} payment mode switch(es) for approval`
        : "No payment mode changes submitted"
      : action === "separation"
        ? `Sent ${appliedCount} invoice(s) to Invoice Separation`
        : action === "credit"
          ? `Sent remaining balance on ${appliedCount} invoice(s) to Credit`
          : `Updated ${appliedCount} invoice(s) to ${paymentType}`;
    return res.json({
      success: true,
      message: successMessage,
      results: updated,
    });
  } catch (err) {
    await transaction.rollback();
    console.error("applySpecialInvoiceTreatment:", err);
    return res.status(500).json({
      success: false,
      message: err.message || "Failed to apply special invoice treatment",
    });
  }
};
