/**
 * Supplier advance payment — separate from customer.js and from legacy createSupplierPayment.
 * Applies payment to purchase invoices (FIFO or explicit lines); remainder posts as supplier advance (prepaid / accrual).
 */

const db = require("../models");
const { getAndUpdateNumber } = require("../services/numberGen.js");
const {
  SuppliersInfo,
  GeneralLedger,
  Account,
  SupplierEntry,
} = require("../models");
const {
  recordActivity,
  pickActor,
} = require("../services/activityAuditService");
const { parseAmount } = require("../utils/parseAmount");
const { validatePostingDate } = require("../utils/validatePostingDate");

const SEE_ALL_PAY_BILLS = "See All Pay Bills";
const SUPERUSER_KEYS = ["Administrator", "Super Administrator", "Admin"];

function parseFuncList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  return String(value || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function normPersonId(value) {
  return String(value || "").trim();
}

function isUserCodeLabel(value) {
  return /^USER-\d+$/i.test(normPersonId(value));
}

function personDisplayName(row) {
  if (!row) return "";
  const fromParts = [row.firstname || row.firstName, row.lastname || row.lastName]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");
  if (fromParts) return fromParts;
  const username = String(row.username || "").trim();
  if (username && !isUserCodeLabel(username)) return username;
  const email = String(row.email || "").trim();
  if (email.includes("@")) {
    const local = email.split("@")[0];
    if (local && !isUserCodeLabel(local)) return local;
  }
  return "";
}

function addPersonNameKeys(map, row) {
  const name = personDisplayName(row);
  if (!name) return;
  const keys = [
    row.id,
    row.user_id,
    row.userId,
    row.membership_user_id,
    row.username,
    row.code,
    row.employeeId,
  ];
  for (const key of keys) {
    const id = normPersonId(key);
    if (id) map[id] = name;
  }
}

function idsForPerson(selectedId, nameMap) {
  const key = normPersonId(selectedId);
  if (!key) return [];
  const aliases = new Set([key]);
  const name = nameMap[key];
  if (name) {
    for (const [id, label] of Object.entries(nameMap)) {
      if (label === name) aliases.add(id);
    }
  }
  return [...aliases];
}

async function loadFacilityPersonMap(facilityId) {
  const map = {};
  const fid = String(facilityId || "").trim();
  if (!fid) return map;

  try {
    const members = await db.sequelize.query(
      `SELECT
         m.user_id AS membership_user_id,
         u.id,
         u.firstname,
         u.lastname,
         u.username,
         u.email,
         u.code
       FROM membership m
       LEFT JOIN users u
         ON TRIM(CONVERT(u.email USING utf8mb4)) COLLATE utf8mb4_unicode_ci
          = TRIM(CONVERT(m.email USING utf8mb4)) COLLATE utf8mb4_unicode_ci
         OR TRIM(CONVERT(u.id USING utf8mb4)) COLLATE utf8mb4_unicode_ci
          = TRIM(CONVERT(m.user_id USING utf8mb4)) COLLATE utf8mb4_unicode_ci
       WHERE TRIM(CONVERT(m.business_id USING utf8mb4)) COLLATE utf8mb4_unicode_ci
           = TRIM(CONVERT(:facilityId USING utf8mb4)) COLLATE utf8mb4_unicode_ci`,
      {
        replacements: { facilityId: fid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    for (const row of members || []) addPersonNameKeys(map, row);
  } catch (err) {
    console.warn("loadFacilityPersonMap membership:", err.message);
  }

  try {
    const users = await db.sequelize.query(
      `SELECT id, firstname, lastname, username, email, code
       FROM users
       WHERE TRIM(CONVERT(facilityId USING utf8mb4)) COLLATE utf8mb4_unicode_ci
           = TRIM(CONVERT(:facilityId USING utf8mb4)) COLLATE utf8mb4_unicode_ci`,
      {
        replacements: { facilityId: fid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    for (const row of users || []) addPersonNameKeys(map, row);
  } catch (err) {
    console.warn("loadFacilityPersonMap users:", err.message);
  }

  try {
    const employees = await db.sequelize.query(
      `SELECT userId, user_id, employeeId,
              firstName AS firstname, lastName AS lastname
       FROM employees
       WHERE TRIM(CONVERT(facilityId USING utf8mb4)) COLLATE utf8mb4_unicode_ci
           = TRIM(CONVERT(:facilityId USING utf8mb4)) COLLATE utf8mb4_unicode_ci`,
      {
        replacements: { facilityId: fid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    for (const row of employees || []) addPersonNameKeys(map, row);
  } catch (err) {
    console.warn("loadFacilityPersonMap employees:", err.message);
  }

  return map;
}

async function resolvePayerNames(userIds, facilityId) {
  const map = await loadFacilityPersonMap(facilityId);
  const missing = [
    ...new Set(
      (userIds || [])
        .map((id) => normPersonId(id))
        .filter((id) => id && !map[id]),
    ),
  ];
  if (!missing.length) return map;
  try {
    const users = await db.sequelize.query(
      `SELECT id, firstname, lastname, username, email, code
       FROM users
       WHERE TRIM(CONVERT(id USING utf8mb4)) COLLATE utf8mb4_unicode_ci IN (:ids)
          OR TRIM(CONVERT(username USING utf8mb4)) COLLATE utf8mb4_unicode_ci IN (:ids)
          OR TRIM(CONVERT(code USING utf8mb4)) COLLATE utf8mb4_unicode_ci IN (:ids)`,
      {
        replacements: { ids: missing },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    for (const u of users || []) addPersonNameKeys(map, u);
  } catch (err) {
    console.warn("resolvePayerNames:", err.message);
  }
  return map;
}

async function userCanSeeAllPayBills(facilityId, userId) {
  const uid = String(userId || "").trim();
  if (!facilityId || !uid) return false;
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
         AND CAST(user_id AS CHAR) = CAST(:userId AS CHAR)
       LIMIT 1`,
      {
        replacements: { facilityId, userId: uid },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );
    const funcs = parseFuncList(memRows[0]?.functionalities);
    const role = String(memRows[0]?.role || "");
    if (SUPERUSER_KEYS.some((k) => funcs.includes(k) || role === k)) {
      return true;
    }
    return funcs.includes(SEE_ALL_PAY_BILLS);
  } catch (err) {
    console.warn("userCanSeeAllPayBills:", err.message);
    return false;
  }
}

/**
 * Deposit on the supplier advance (accrued) account.
 * Credit notes posted onto this account are included in the net, then the
 * part that is still an open credit note is taken back out. A credit note
 * already moved to GIT has its clearing credit on another reference, so
 * dropping only the CN-S lines would subtract that credit from a later deposit.
 */
async function getAccruedSupplierAdvance(facilityId, supplierNo, transaction) {
  const queryOpts = {
    replacements: { facilityId, supplierNo },
    type: db.sequelize.QueryTypes.SELECT,
    ...(transaction ? { transaction } : {}),
  };
  const balRows = await db.sequelize.query(
    `SELECT COALESCE(SUM(dr) - SUM(cr), 0) AS available_advance
     FROM general_ledger
     WHERE facility_id = :facilityId
       AND (
         transaction_ref = :supplierNo
         OR transaction_ref LIKE CONCAT(:supplierNo, '-%')
       )
       AND LOWER(type) IN ('accrued', 'advance')`,
    queryOpts,
  );
  const openRows = await db.sequelize.query(
    `SELECT COALESCE(SUM(LEAST(note_net, remaining)), 0) AS open_on_advance
     FROM (
       SELECT
         GREATEST(ABS(i.amount) - COALESCE(app.applied, 0), 0) AS remaining,
         (
           SELECT COALESCE(SUM(gl.dr), 0) - COALESCE(SUM(gl.cr), 0)
           FROM general_ledger gl
           WHERE gl.facility_id = :facilityId
             AND CONVERT(gl.reference_number USING utf8mb4) COLLATE utf8mb4_unicode_ci
               = CONVERT(i.invoice_ref USING utf8mb4) COLLATE utf8mb4_unicode_ci
             AND LOWER(gl.type) IN ('accrued', 'advance')
             AND (
               gl.transaction_ref = :supplierNo
               OR gl.transaction_ref LIKE CONCAT(:supplierNo, '-%')
             )
         ) AS note_net
       FROM invoices i
       INNER JOIN (
         SELECT ref_no AS cheque_no
         FROM (
           SELECT cheque_no AS ref_no
           FROM supplier_entries
           WHERE facilityId = :facilityId
             AND supplier_number = :supplierNo
             AND cheque_no LIKE 'CN-S%'
           UNION ALL
           SELECT receiptNo AS ref_no
           FROM supplier_entries
           WHERE facilityId = :facilityId
             AND supplier_number = :supplierNo
             AND receiptNo LIKE 'CN-S%'
         ) refs
         GROUP BY ref_no
       ) se
         ON CONVERT(se.cheque_no USING utf8mb4) COLLATE utf8mb4_unicode_ci
          = CONVERT(i.invoice_ref USING utf8mb4) COLLATE utf8mb4_unicode_ci
       LEFT JOIN (
         SELECT credit_note_number, SUM(amount) AS applied
         FROM credit_note_applications
         WHERE facility_id = :facilityId
           AND UPPER(invoice_ref) <> 'ADVANCE'
         GROUP BY credit_note_number
       ) app
         ON CONVERT(app.credit_note_number USING utf8mb4) COLLATE utf8mb4_unicode_ci
          = CONVERT(i.invoice_ref USING utf8mb4) COLLATE utf8mb4_unicode_ci
       WHERE i.facility_id = :facilityId
         AND i.type = 'purchase'
         AND i.invoice_ref LIKE 'CN-S%'
         AND i.amount < 0
     ) notes
     WHERE remaining > 0.009
       AND note_net > 0.009`,
    queryOpts,
  );
  const net = parseFloat(balRows[0]?.available_advance || 0);
  const openOnAdvance = parseFloat(openRows[0]?.open_on_advance || 0);
  return Math.max(0, net - openOnAdvance);
}

/**
 * Cash paid beyond open bills, same pool as the Supplier Advances report.
 * One net for the supplier. A later GIT credit uses a new reference, so
 * grouping each reference on its own would keep the original payment.
 */
async function getPrepaidSupplierAdvance(facilityId, supplierNo, transaction) {
  const balRows = await db.sequelize.query(
    `SELECT GREATEST(0, COALESCE(SUM(dr), 0) - COALESCE(SUM(cr), 0)) AS available_prepaid
     FROM general_ledger
     WHERE facility_id = :facilityId
       AND (
         transaction_ref = :supplierNo
         OR transaction_ref LIKE CONCAT(:supplierNo, '-%')
       )
       AND LOWER(COALESCE(type, '')) IN ('payable', 'payables', 'payment')
       AND transaction_ref IS NOT NULL
       AND transaction_ref <> ''`,
    {
      replacements: { facilityId, supplierNo },
      type: db.sequelize.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
  return Math.max(0, parseFloat(balRows[0]?.available_prepaid || 0));
}

/** Available supplier deposit: accrued advance plus unmatched overpayment. */
async function getAvailableSupplierAdvance(facilityId, supplierNo, transaction) {
  const [accrued, prepaid] = await Promise.all([
    getAccruedSupplierAdvance(facilityId, supplierNo, transaction),
    getPrepaidSupplierAdvance(facilityId, supplierNo, transaction),
  ]);
  return accrued + prepaid;
}

/**
 * Open vendor credit notes (CN-S) not yet applied to a bill, refund, or GIT.
 * Remaining = credit total − applications.
 */
async function getOpenVendorCredits(facilityId, supplierNo, transaction) {
  const rows = await db.sequelize.query(
    `SELECT
       i.invoice_ref AS credit_note_number,
       ABS(i.amount) AS total_amount,
       COALESCE(app.applied, 0) AS applied,
       GREATEST(ABS(i.amount) - COALESCE(app.applied, 0), 0) AS remaining
     FROM invoices i
     INNER JOIN (
       SELECT ref_no AS cheque_no, MAX(supplier_number) AS supplier_number
       FROM (
         SELECT cheque_no AS ref_no, supplier_number
         FROM supplier_entries
         WHERE facilityId = :facilityId
           AND supplier_number = :supplierNo
           AND cheque_no LIKE 'CN-S%'
         UNION ALL
         SELECT receiptNo AS ref_no, supplier_number
         FROM supplier_entries
         WHERE facilityId = :facilityId
           AND supplier_number = :supplierNo
           AND receiptNo LIKE 'CN-S%'
       ) refs
       GROUP BY ref_no
     ) se
       ON CONVERT(se.cheque_no USING utf8mb4) COLLATE utf8mb4_unicode_ci
        = CONVERT(i.invoice_ref USING utf8mb4) COLLATE utf8mb4_unicode_ci
     LEFT JOIN (
       SELECT credit_note_number, SUM(amount) AS applied
       FROM credit_note_applications
       WHERE facility_id = :facilityId
         AND UPPER(invoice_ref) <> 'ADVANCE'
       GROUP BY credit_note_number
     ) app
       ON CONVERT(app.credit_note_number USING utf8mb4) COLLATE utf8mb4_unicode_ci
        = CONVERT(i.invoice_ref USING utf8mb4) COLLATE utf8mb4_unicode_ci
     WHERE i.facility_id = :facilityId
       AND i.type = 'purchase'
       AND i.invoice_ref LIKE 'CN-S%'
       AND i.amount < 0
     HAVING remaining > 0.009
     ORDER BY i.transaction_date ASC, i.invoice_ref ASC`,
    {
      replacements: { facilityId, supplierNo },
      type: db.sequelize.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
  return rows.map((row) => ({
    creditNoteNumber: row.credit_note_number,
    remaining: parseFloat(row.remaining) || 0,
  }));
}

async function getOpenVendorCreditTotal(facilityId, supplierNo, transaction) {
  const rows = await getOpenVendorCredits(facilityId, supplierNo, transaction);
  return rows.reduce((sum, row) => sum + row.remaining, 0);
}

/**
 * Resolve Goods in Transit CoA account for a facility.
 * Prefers description match, then known codes (112103 / 100022).
 */
async function resolveGoodsInTransitAccount(facilityId, transaction) {
  const opts = transaction ? { transaction } : {};
  const byDesc = await db.sequelize.query(
    `SELECT code, parent_code, description, category, type, account_nature
     FROM account_category
     WHERE facility_id = :facilityId
       AND is_active = 1
       AND category = 'assets'
       AND LOWER(TRIM(description)) IN (
         'goods in transit',
         'goods-in-transit',
         'goods in-transit'
       )
     ORDER BY code
     LIMIT 1`,
    {
      replacements: { facilityId },
      type: db.sequelize.QueryTypes.SELECT,
      ...opts,
    },
  );
  if (byDesc[0]) {
    return byDesc[0];
  }

  for (const code of ["112103", "100022"]) {
    const acc = await db.AccountCategory.findOne({
      where: { code, facility_id: facilityId },
      ...opts,
    });
    if (acc) return acc;
  }
  return null;
}

/**
 * Expense head for writing off GIT.
 * Prefers Goods in Transit Loss, then Inventory Write-off.
 */
async function resolveGitWriteOffExpenseAccount(
  facilityId,
  preferredCode,
  transaction,
) {
  const opts = transaction ? { transaction } : {};
  if (preferredCode) {
    const preferred = await db.AccountCategory.findOne({
      where: { code: String(preferredCode).trim(), facility_id: facilityId },
      ...opts,
    });
    if (preferred) return preferred;
  }

  const byDesc = await db.sequelize.query(
    `SELECT code, parent_code, description, category, type, account_nature
     FROM account_category
     WHERE facility_id = :facilityId
       AND is_active = 1
       AND category = 'expenses'
       AND LOWER(TRIM(description)) IN (
         'goods in transit loss',
         'goods-in-transit loss',
         'inventory write-off',
         'inventory write off'
       )
     ORDER BY
       CASE LOWER(TRIM(description))
         WHEN 'goods in transit loss' THEN 1
         WHEN 'goods-in-transit loss' THEN 2
         WHEN 'inventory write-off' THEN 3
         WHEN 'inventory write off' THEN 4
         ELSE 9
       END,
       code
     LIMIT 1`,
    {
      replacements: { facilityId },
      type: db.sequelize.QueryTypes.SELECT,
      ...opts,
    },
  );
  if (byDesc[0]) return byDesc[0];

  for (const code of ["800904", "800901"]) {
    const acc = await db.AccountCategory.findOne({
      where: { code, facility_id: facilityId },
      ...opts,
    });
    if (acc) return acc;
  }
  return null;
}

/** Available goods-in-transit pool (deposit reclassified as GIT CoA). */
async function getAvailableSupplierGoodsInTransit(
  facilityId,
  supplierNo,
  transaction,
  gitAccountCode,
) {
  let accountCode = gitAccountCode;
  if (!accountCode) {
    const gitAcc = await resolveGoodsInTransitAccount(facilityId, transaction);
    accountCode = gitAcc?.code || null;
  }

  const balRows = await db.sequelize.query(
    accountCode
      ? `SELECT COALESCE(SUM(dr) - SUM(cr), 0) AS available_git
         FROM general_ledger
         WHERE facility_id = :facilityId
           AND transaction_ref = :supplierNo
           AND account_code = :accountCode
           AND LOWER(type) IN ('goods_in_transit', 'git', 'inventory', 'prepayment')`
      : `SELECT COALESCE(SUM(dr) - SUM(cr), 0) AS available_git
         FROM general_ledger
         WHERE facility_id = :facilityId
           AND transaction_ref = :supplierNo
           AND LOWER(type) IN ('goods_in_transit', 'git')`,
    {
      replacements: {
        facilityId,
        supplierNo,
        ...(accountCode ? { accountCode } : {}),
      },
      type: db.sequelize.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
  return Math.max(0, parseFloat(balRows[0]?.available_git || 0));
}

function parseApplyDepositVendorTypes(value) {
  return [
    ...new Set(
      String(value || "")
        .split(",")
        .map((t) => {
          const v = String(t || "").trim().toLowerCase();
          if (v === "inventories") return "inventory";
          if (v === "expenses") return "expense";
          if (v === "inventory" || v === "expense" || v === "all") return v;
          return "";
        })
        .filter(Boolean),
    ),
  ];
}

function vendorTypeSqlForApplyDeposit(types) {
  const set = new Set(types);
  if (!types.length || set.has("all") || (set.has("inventory") && set.has("expense"))) {
    return "";
  }
  if (set.has("inventory")) {
    return ` AND (LOWER(TRIM(IFNULL(s.vendor_type, ''))) IN ('inventory', 'all', '')
      OR s.vendor_type IS NULL)`;
  }
  if (set.has("expense")) {
    return ` AND (LOWER(TRIM(IFNULL(s.vendor_type, ''))) IN ('expense', 'all', '')
      OR s.vendor_type IS NULL)`;
  }
  return "";
}

/**
 * GET /api/v1/suppliers-for-apply-deposit
 * Inventory vendors by default; optional withBalance=1 limits to those with
 * an open vendor credit note, a deposit, or goods-in-transit.
 */
exports.listSuppliersForApplyDeposit = async (req, res) => {
  try {
    const facilityId = String(req.query.facilityId || "").trim();
    if (!facilityId) {
      return res.status(400).json({
        success: false,
        message: "facilityId is required",
      });
    }

    const types = parseApplyDepositVendorTypes(
      req.query.vendorTypes || req.query.vendorType || "inventory",
    );
    const withBalanceRaw = String(req.query.withBalance ?? "1").toLowerCase();
    const withBalance =
      withBalanceRaw !== "0" &&
      withBalanceRaw !== "false" &&
      withBalanceRaw !== "no";

    const gitAcc = await resolveGoodsInTransitAccount(facilityId);
    const gitCode = gitAcc?.code || null;
    const typeSql = vendorTypeSqlForApplyDeposit(types);

    const gitTypeSql = gitCode
      ? `AND account_code = :gitCode
         AND line_type IN ('goods_in_transit', 'git', 'inventory', 'prepayment')`
      : `AND line_type IN ('goods_in_transit', 'git')`;

    const balanceFilter = withBalance
      ? `WHERE available_deposit > 0.009
           OR available_credit_note > 0.009
           OR available_git > 0.009`
      : "";

    // One range read of SUP- ledger lines. Joining every supplier with
    // LIKE supplier-% makes MariaDB scan the whole ledger.
    const rows = await db.sequelize.query(
      `WITH party AS (
         SELECT
           transaction_ref,
           SUBSTRING_INDEX(transaction_ref, '-', 2) AS supplier_number,
           reference_number,
           LOWER(COALESCE(type, '')) AS line_type,
           account_code,
           SUM(dr) AS dr_sum,
           SUM(cr) AS cr_sum
         FROM general_ledger
         WHERE facility_id = :facilityId
           AND transaction_ref LIKE 'SUP-%'
         GROUP BY
           transaction_ref,
           SUBSTRING_INDEX(transaction_ref, '-', 2),
           reference_number,
           LOWER(COALESCE(type, '')),
           account_code
       ),
       notes AS (
         SELECT
           se.supplier_number,
           GREATEST(ABS(i.amount) - COALESCE(app.applied, 0), 0) AS remaining,
           COALESCE(gln.note_net, 0) AS note_net
         FROM invoices i
         INNER JOIN (
           SELECT ref_no, MAX(supplier_number) AS supplier_number
           FROM (
             SELECT cheque_no AS ref_no, supplier_number
             FROM supplier_entries
             WHERE facilityId = :facilityId
               AND cheque_no LIKE 'CN-S%'
             UNION ALL
             SELECT receiptNo AS ref_no, supplier_number
             FROM supplier_entries
             WHERE facilityId = :facilityId
               AND receiptNo LIKE 'CN-S%'
           ) refs
           GROUP BY ref_no
         ) se ON se.ref_no = i.invoice_ref
         LEFT JOIN (
           SELECT credit_note_number, SUM(amount) AS applied
           FROM credit_note_applications
           WHERE facility_id = :facilityId
             AND UPPER(invoice_ref) <> 'ADVANCE'
           GROUP BY credit_note_number
         ) app ON app.credit_note_number = i.invoice_ref
         LEFT JOIN (
           SELECT
             supplier_number,
             reference_number,
             SUM(dr_sum - cr_sum) AS note_net
           FROM party
           WHERE line_type IN ('accrued', 'advance')
             AND reference_number LIKE 'CN-S%'
           GROUP BY supplier_number, reference_number
         ) gln
           ON gln.reference_number = i.invoice_ref
          AND gln.supplier_number = se.supplier_number
         WHERE i.facility_id = :facilityId
           AND i.type = 'purchase'
           AND i.invoice_ref LIKE 'CN-S%'
           AND i.amount < 0
       )
       SELECT
         supplier_number,
         supplier_name,
         vendor_type,
         email,
         phone,
         available_deposit,
         available_credit_note,
         available_git
       FROM (
         SELECT
           s.supplier_number,
           s.supplier_name,
           s.vendor_type,
           s.email,
           s.phone,
           GREATEST(COALESCE(adv.bal, 0) - COALESCE(cn_adv.bal, 0), 0)
             + GREATEST(COALESCE(prepaid.bal, 0), 0) AS available_deposit,
           GREATEST(COALESCE(cn.bal, 0), 0) AS available_credit_note,
           GREATEST(COALESCE(git.bal, 0), 0) AS available_git
         FROM (
           SELECT
             supplier_number,
             MAX(NULLIF(supplier_name, '')) AS supplier_name,
             MAX(vendor_type) AS vendor_type,
             MAX(email) AS email,
             MAX(phone) AS phone
           FROM suppliersinfo
           WHERE facilityId = :facilityId
           GROUP BY supplier_number
         ) s
         LEFT JOIN (
           SELECT supplier_number, SUM(dr_sum - cr_sum) AS bal
           FROM party
           WHERE line_type IN ('accrued', 'advance')
           GROUP BY supplier_number
         ) adv ON adv.supplier_number = s.supplier_number
         LEFT JOIN (
           SELECT supplier_number, SUM(ref_net) AS bal
           FROM (
             SELECT
               transaction_ref,
               MAX(supplier_number) AS supplier_number,
               GREATEST(0, SUM(dr_sum) - SUM(cr_sum)) AS ref_net
             FROM party
             WHERE line_type IN ('payable', 'payables', 'payment')
             GROUP BY transaction_ref
           ) pref
           GROUP BY supplier_number
         ) prepaid ON prepaid.supplier_number = s.supplier_number
         LEFT JOIN (
           SELECT transaction_ref AS supplier_number, SUM(dr_sum - cr_sum) AS bal
           FROM party
           WHERE 1 = 1
             ${gitTypeSql}
           GROUP BY transaction_ref
         ) git ON git.supplier_number = s.supplier_number
         LEFT JOIN (
           SELECT supplier_number, SUM(remaining) AS bal
           FROM notes
           GROUP BY supplier_number
         ) cn ON cn.supplier_number = s.supplier_number
         LEFT JOIN (
           SELECT supplier_number, SUM(LEAST(note_net, remaining)) AS bal
           FROM notes
           WHERE remaining > 0.009
             AND note_net > 0.009
           GROUP BY supplier_number
         ) cn_adv ON cn_adv.supplier_number = s.supplier_number
         WHERE 1 = 1
           ${typeSql}
       ) listed
       ${balanceFilter}
       ORDER BY supplier_name ASC
       LIMIT 2000`,
      {
        replacements: {
          facilityId,
          ...(gitCode ? { gitCode } : {}),
        },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );

    return res.json({
      success: true,
      results: rows,
      count: rows.length,
      withBalance,
      vendorTypes: types.length ? types : ["inventory"],
    });
  } catch (err) {
    console.error("listSuppliersForApplyDeposit:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to load suppliers",
    });
  }
};

async function getBillAmountDue(facilityId, invoiceRef, transaction) {
  const rows = await db.sequelize.query(
    `SELECT
       i.amount,
       COALESCE(payments.total_paid, 0) AS total_paid,
       GREATEST(i.amount - COALESCE(payments.total_paid, 0), 0) AS amount_due
     FROM invoices i
     LEFT JOIN (
       SELECT
         reference_number AS transaction_ref,
         facility_id,
         SUM(
           CASE
             WHEN type = 'bank' THEN cr
             WHEN type = 'payment' THEN dr
             ELSE 0
           END
         ) AS total_paid
       FROM general_ledger
       WHERE type IN ('bank', 'payment')
         AND facility_id = :facilityId
         AND reference_number = :invoiceRef
       GROUP BY reference_number, facility_id
     ) payments
       ON payments.transaction_ref = i.invoice_ref
      AND payments.facility_id = i.facility_id
     WHERE i.invoice_ref = :invoiceRef
       AND i.facility_id = :facilityId
       AND i.type = 'purchase'
     LIMIT 1`,
    {
      replacements: { facilityId, invoiceRef },
      type: db.sequelize.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
  return rows[0] || null;
}

/**
 * Bank/payable lines historically used `account.head`. Chart of accounts lives in
 * `account_category.code`; many facilities have no legacy `account` row per code.
 * Resolve head for GL posting: legacy Account first, then active CoA row.
 */
async function resolvePostingAccountHead(facilityId, headCode) {
  const code = String(headCode || "").trim();
  if (!code) return null;

  const legacy = await Account.findOne({
    where: { head: code, facilityId },
  });
  if (legacy) return legacy;

  let coa = await db.AccountCategory.findOne({
    where: { code, facilityId, isActive: true },
  });
  if (!coa) {
    coa = await db.AccountCategory.findOne({
      where: { code, facilityId },
    });
  }
  if (!coa) return null;

  const parent = coa.parentCode
    ? String(coa.parentCode).trim()
    : code.length >= 6
      ? code.substring(0, 6)
      : code;

  return {
    head: code,
    subhead: parent,
    description: coa.description || code,
  };
}

async function getSupplierLedgerBalance(supplier_number, facilityId) {
  const result = await db.sequelize.query(
    `SELECT SUM(cr) - SUM(dr) AS balance
     FROM general_ledger
     WHERE transaction_ref = :supplier_number
       AND facility_id = :facilityId
       AND type IN ('payable', 'payment', 'accrued')`,
    {
      replacements: { supplier_number, facilityId },
      type: db.Sequelize.QueryTypes.SELECT,
    },
  );
  return parseFloat(result[0]?.balance || 0);
}

const OUTSTANDING_PURCHASE_INVOICES_SQL = `
  SELECT
    i.invoice_id,
    i.invoice_ref,
    i.ref_number,
    i.transaction_date,
    i.due_date,
    i.amount,
    i.description,
    COALESCE(payments.total_paid, 0) AS total_paid,
    GREATEST(i.amount - COALESCE(payments.total_paid, 0), 0) AS amount_due,
    COALESCE(
      NULLIF(se_mode.mode_of_payment, ''),
      NULLIF(gl_mode.mode_of_payment, ''),
      'credit'
    ) AS mode_of_payment,
    CASE
      WHEN COALESCE(payments.total_paid, 0) >= i.amount THEN 'Paid'
      WHEN COALESCE(payments.total_paid, 0) > 0 THEN 'Partially Paid'
      ELSE 'Unpaid'
    END AS status
  FROM invoices i
  LEFT JOIN (
    SELECT
      reference_number AS transaction_ref,
      facility_id,
      SUM(
        CASE
          WHEN type = 'bank' THEN cr
          WHEN type = 'payment' THEN dr
          ELSE 0
        END
      ) AS total_paid
    FROM general_ledger
    WHERE type IN ('bank', 'payment')
      AND facility_id = :facilityId
      AND reference_number IS NOT NULL
      AND reference_number != ''
    GROUP BY reference_number, facility_id
  ) payments
    ON payments.transaction_ref = i.invoice_ref
    AND payments.facility_id = i.facility_id
  LEFT JOIN (
    SELECT
      ref_key,
      facilityId,
      COALESCE(
        MAX(CASE
          WHEN type = 'purchase' AND NULLIF(mode_of_payment, '') IS NOT NULL
          THEN mode_of_payment
        END),
        MAX(NULLIF(mode_of_payment, ''))
      ) AS mode_of_payment
    FROM (
      SELECT receiptNo AS ref_key, facilityId, type, mode_of_payment
      FROM supplier_entries
      WHERE facilityId = :facilityId
        AND receiptNo IS NOT NULL
        AND receiptNo != ''
      UNION ALL
      SELECT link_id AS ref_key, facilityId, type, mode_of_payment
      FROM supplier_entries
      WHERE facilityId = :facilityId
        AND link_id IS NOT NULL
        AND link_id != ''
    ) se_src
    GROUP BY ref_key, facilityId
  ) se_mode
    ON se_mode.ref_key = i.invoice_ref
    AND se_mode.facilityId = i.facility_id
  LEFT JOIN (
    SELECT
      reference_number AS transaction_ref,
      facility_id,
      MAX(NULLIF(mode_of_payment, '')) AS mode_of_payment
    FROM general_ledger
    WHERE facility_id = :facilityId
      AND reference_number IS NOT NULL
      AND reference_number != ''
    GROUP BY reference_number, facility_id
  ) gl_mode
    ON gl_mode.transaction_ref = i.invoice_ref
    AND gl_mode.facility_id = i.facility_id
  WHERE i.type = 'purchase'
    AND i.ref_number = :supplierNo
    AND i.facility_id = :facilityId
  ORDER BY i.transaction_date ASC, i.invoice_id ASC
`;

async function loadOutstandingPurchaseInvoices(supplierNo, facilityId) {
  const rows = await db.sequelize.query(OUTSTANDING_PURCHASE_INVOICES_SQL, {
    replacements: { supplierNo, facilityId },
    type: db.sequelize.QueryTypes.SELECT,
  });
  return rows.map((inv) => ({
    ...inv,
    amount_due: parseFloat(inv.amount_due || 0),
    amount: parseFloat(inv.amount || 0),
    total_paid: parseFloat(inv.total_paid || 0),
  }));
}

function buildFifoPurchaseAllocations(withDueRaw, amount_paid, allocation_order) {
  const order =
    allocation_order === "lifo" || allocation_order === "fifo"
      ? allocation_order
      : "fifo";

  const withDue = withDueRaw.filter((inv) => inv.amount_due > 0).slice();

  if (order === "lifo") {
    withDue.sort(
      (a, b) =>
        new Date(b.transaction_date) - new Date(a.transaction_date) ||
        (b.invoice_id || 0) - (a.invoice_id || 0),
    );
  }

  let pool = parseFloat(amount_paid);
  const invoices = [];
  for (const inv of withDue) {
    if (pool <= 0) break;
    const due = inv.amount_due;
    if (due <= 0) continue;
    const apply = Math.min(pool, due);
    invoices.push({ invoice_ref: inv.invoice_ref, amount_paid: apply });
    pool -= apply;
  }

  const totalApplied = invoices.reduce(
    (s, x) => s + parseFloat(x.amount_paid || 0),
    0,
  );

  const allocation = {
    strategy:
      order === "lifo"
        ? "LIFO_by_transaction_date"
        : "FIFO_by_transaction_date",
    outstanding_snapshot: withDue.map((inv) => ({
      invoice_id: inv.invoice_id,
      invoice_ref: inv.invoice_ref,
      amount_due: inv.amount_due,
      transaction_date: inv.transaction_date,
      status: inv.status,
    })),
    allocated_invoices: invoices,
    total_applied_to_invoices: totalApplied,
    remaining_after_invoices: pool,
  };

  return { invoices, allocation, withDue };
}

function validateLinesAgainstOutstanding(invoiceLines, dueByRef) {
  for (const row of invoiceLines) {
    const ref = row.invoice_ref;
    const pay = parseFloat(row.amount_paid) || 0;
    if (pay <= 0) continue;
    const due = dueByRef.get(ref);
    if (due === undefined) {
      return { error: `Bill ${ref} is not outstanding for this supplier` };
    }
    if (pay > due + 0.02) {
      return {
        error: `Amount for ${ref} cannot exceed balance due (${due})`,
      };
    }
  }
  return { ok: true };
}

/**
 * GET /api/v1/get-outstanding-supplier-invoices?supplierNo=&facilityId=
 */
exports.getOutstandingSupplierPurchaseInvoices = async (req, res) => {
  try {
    const { supplierNo, facilityId } = req.query;
    const releaseReceipt = String(req.query.releaseReceipt || "").trim();
    if (!supplierNo || !facilityId) {
      return res.status(400).json({
        success: false,
        message: "supplierNo and facilityId are required",
      });
    }
    let rows = await loadOutstandingPurchaseInvoices(supplierNo, facilityId);
    if (releaseReceipt && /^SAP[-_]/i.test(releaseReceipt)) {
      const entry = await SupplierEntry.findOne({
        where: { facilityId, receiptNo: releaseReceipt },
        raw: true,
      });
      if (
        entry &&
        String(entry.supplier_number || "").trim() === String(supplierNo).trim()
      ) {
        const assignedRows = await findAssignedBillPayments(
          facilityId,
          releaseReceipt,
          entry.supplier_number,
          entry.created_at || entry.transaction_date,
        );
        rows = releaseAssignedAmounts(rows, assignedRows);
      }
    }
    const outstanding = rows.filter((r) => r.amount_due > 0.000001);
    return res.json({
      success: true,
      results: outstanding.map((inv) => ({
        invoice_id: inv.invoice_id,
        invoice_ref: inv.invoice_ref,
        ref_number: inv.ref_number,
        transaction_date: inv.transaction_date,
        due_date: inv.due_date,
        amount: inv.amount,
        description: inv.description,
        total_paid: inv.total_paid,
        amount_due: inv.amount_due,
        balance_due: inv.amount_due,
        mode_of_payment: inv.mode_of_payment || "credit",
        status: inv.status,
      })),
      count: outstanding.length,
    });
  } catch (error) {
    console.error("getOutstandingSupplierPurchaseInvoices:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * POST /api/v1/supplier-advance-payment
 * Body: amount_paid, supplier_number, facilityId, userId, payable_code, payable_accural_code,
 * mod_account_code (optional if accountHead/bankAccount sent), bank_account_id,
 * narration, mode_of_payment, transaction_date, cheque_number,
 * invoices[] optional, allocation_order optional.
 */
exports.createSupplierAdvancePayment = async (req, res) => {
  console.log(
    "[supplier-advance-payment] req.body",
    JSON.stringify(req.body, null, 2),
  );

  let {
    transaction_date,
    amount_paid,
    supplier_number,
    supplierNo,
    mode_of_payment,
    cheque_number,
    facilityId,
    facilityID,
    userId,
    narration,
    accountHead,
    bankAccount,
    payable_code,
    payable_accural_code,
    invoices: invoicesFromBody,
    allocation_order,
    mod_account_code,
    bank_account_id,
    line_of_business = "General",
    payment_splits: paymentSplitsFromBody,
    attachments: attachmentsFromBody,
  } = req.body;

  const facility = facilityId || facilityID;
  const supplierNoResolved = supplier_number || supplierNo;

  const paymentSplits = Array.isArray(paymentSplitsFromBody)
    ? paymentSplitsFromBody
        .map((s) => ({
          mode: String(s?.mode || "")
            .toLowerCase()
            .trim(),
          amount: parseFloat(s?.amount) || 0,
          accountHead: s?.accountHead || null,
          bankAccount: s?.bankAccount || null,
        }))
        .filter((s) => s.amount > 0)
    : [];
  const isSplitPayment =
    paymentSplits.length > 0 ||
    ["cash+transfer", "split", "cash_transfer"].includes(
      String(mode_of_payment || "")
        .toLowerCase()
        .trim(),
    );

  let invoices = Array.isArray(invoicesFromBody) ? invoicesFromBody : [];
  invoices = invoices.filter(
    (x) => x && parseFloat(x.amount_paid) > 0 && x.invoice_ref,
  );

  let allocationMeta = null;

  if (!supplierNoResolved) {
    return res.status(400).json({ error: "supplier_number is required" });
  }
  const amountPaidNum =
    isSplitPayment && paymentSplits.length > 0
      ? paymentSplits.reduce((s, x) => s + x.amount, 0)
      : parseFloat(amount_paid);
  if (!amountPaidNum || isNaN(amountPaidNum) || amountPaidNum <= 0) {
    return res.status(400).json({ error: "Valid amount_paid is required" });
  }
  if (isSplitPayment) {
    if (paymentSplits.length === 0) {
      return res.status(400).json({
        error: "payment_splits with amounts are required for Cash + Transfer",
      });
    }
    const hasCash = paymentSplits.some((s) => s.mode === "cash");
    const hasBank = paymentSplits.some(
      (s) =>
        s.mode === "bank" ||
        s.mode === "transfer" ||
        s.mode === "bank transfer",
    );
    if (!hasCash || !hasBank) {
      return res.status(400).json({
        error:
          "Cash + Transfer requires both a cash and a transfer amount",
      });
    }
    if (
      amount_paid != null &&
      Math.abs(parseFloat(amount_paid) - amountPaidNum) > 0.02
    ) {
      return res.status(400).json({
        error: "payment_splits total must equal amount_paid",
      });
    }
    mode_of_payment = "cash+transfer";
  }
  if (!facility) {
    return res.status(400).json({ error: "facilityId is required" });
  }
  if (!userId) {
    return res.status(400).json({ error: "userId is required" });
  }

  const transactionDate = transaction_date
    ? new Date(transaction_date)
    : new Date();
  const lineOfBusinessString = String(line_of_business);

  try {
    const supplier = await SuppliersInfo.findOne({
      where: { supplier_number: supplierNoResolved, facilityId: facility },
    });
    if (!supplier) {
      return res.status(404).json({ error: "Supplier not found" });
    }

    const supplierName = supplier.supplier_name || supplierNoResolved;

    let resolvedBankAccountId =
      bank_account_id ||
      bankAccount?.id ||
      (accountHead?.head ? accountHead.head : null);
    let modCode = mod_account_code;
    let bankAccountRow = null;
    let resolvedSplits = [];

    if (isSplitPayment) {
      for (const split of paymentSplits) {
        const isCash = split.mode === "cash";
        let headCode = null;
        let bankId = null;
        let accountDesc = "";
        if (isCash) {
          headCode = split.accountHead?.head || accountHead?.head;
          if (!headCode) {
            return res.status(400).json({
              error: "Cash account is required for the cash portion",
            });
          }
          bankId = headCode;
          accountDesc = split.accountHead?.description || "";
        } else {
          const bankIdRaw = split.bankAccount?.id || bankAccount?.id;
          if (!bankIdRaw) {
            return res.status(400).json({
              error: "Bank account is required for the transfer portion",
            });
          }
          const ba = await db.bank_account.findOne({
            where: { id: bankIdRaw, facilityId: facility, status: "active" },
          });
          if (!ba) {
            return res
              .status(404)
              .json({ error: "Bank account not found or inactive" });
          }
          headCode = ba.head;
          bankId = ba.id;
          accountDesc = ba.account_name || ba.bank_name || "";
        }
        const acct = await resolvePostingAccountHead(facility, headCode);
        if (!acct) {
          return res.status(404).json({
            error: `Cash/Bank account not found for code: ${headCode}`,
          });
        }
        resolvedSplits.push({
          mode: isCash ? "cash" : "bank",
          amount: split.amount,
          account: acct,
          bankId,
          accountDesc,
          headCode,
        });
      }
      // Primary ids used on payable/advance legs (first split)
      resolvedBankAccountId = resolvedSplits[0]?.bankId || null;
      modCode = resolvedSplits[0]?.headCode || null;
      bankAccountRow = resolvedSplits[0]?.account || null;
    } else {
      if (!resolvedBankAccountId) {
        return res.status(400).json({
          error:
            "bank_account_id or bankAccount.id / accountHead.head is required",
        });
      }

      if (!modCode && accountHead?.head) {
        modCode = accountHead.head;
      }
      if (!modCode && bankAccount?.id) {
        const bankRow = await db.bank_account.findOne({
          where: {
            id: bankAccount.id,
            facilityId: facility,
            status: "active",
          },
        });
        modCode = bankRow?.head;
      }
      if (!modCode) {
        return res.status(400).json({
          error:
            "Could not resolve payment account (mod_account_code / accountHead / bankAccount)",
        });
      }

      bankAccountRow = await resolvePostingAccountHead(facility, modCode);
      if (!bankAccountRow) {
        return res.status(404).json({
          error: `Bank/Cash account not found for code: ${modCode} (add to Chart of Accounts or legacy account table)`,
        });
      }
    }

    const payableCodeUse =
      payable_code || supplier.payable_code;
    const accrualCodeUse =
      payable_accural_code ||
      supplier.payable_accural_code ||
      supplier.payable_accrual_code;

    if (!payableCodeUse || !accrualCodeUse) {
      return res.status(400).json({
        error:
          "payable_code and payable_accural_code are required (or set on supplier record)",
      });
    }

    const payableAccount = await resolvePostingAccountHead(
      facility,
      payableCodeUse,
    );
    const accruedAccount = await resolvePostingAccountHead(
      facility,
      accrualCodeUse,
    );

    if (!payableAccount) {
      return res.status(404).json({
        error: `Payable account not found: ${payableCodeUse}`,
      });
    }
    if (!accruedAccount) {
      return res.status(404).json({
        error: `Payable accrual / advance account not found: ${accrualCodeUse}`,
      });
    }

    const outstandingRows = await loadOutstandingPurchaseInvoices(
      supplierNoResolved,
      facility,
    );
    const dueByRef = new Map(
      outstandingRows.map((r) => [r.invoice_ref, r.amount_due]),
    );

    if (invoices.length === 0) {
      const { invoices: fifoInv, allocation } = buildFifoPurchaseAllocations(
        outstandingRows,
        amountPaidNum,
        allocation_order,
      );
      invoices = fifoInv;
      allocationMeta = allocation;
    } else {
      const check = validateLinesAgainstOutstanding(invoices, dueByRef);
      if (check.error) {
        return res.status(400).json({ error: check.error });
      }
    }

    const sumAlloc = invoices.reduce(
      (s, x) => s + (parseFloat(x.amount_paid) || 0),
      0,
    );
    if (sumAlloc > amountPaidNum + 0.02) {
      return res.status(400).json({
        error:
          "Sum of bill allocations cannot exceed total amount paid",
      });
    }

    const totalOutstandingServer = outstandingRows.reduce(
      (s, r) => s + (parseFloat(r.amount_due) || 0),
      0,
    );
    if (totalOutstandingServer > 0.02 && invoices.length > 0) {
      const requiredOnBills = Math.min(amountPaidNum, totalOutstandingServer);
      if (sumAlloc + 0.02 < requiredOnBills) {
        return res.status(400).json({
          error: `Apply the full payment to outstanding bills (up to each balance due). At least ${requiredOnBills.toFixed(2)} required on bill lines; received ${sumAlloc.toFixed(2)}.`,
        });
      }
    }

    const remainderToAdvance = Math.max(0, amountPaidNum - sumAlloc);
    console.log("[supplier-advance-payment] resolved allocation", {
      amount_paid_total: amountPaidNum,
      invoice_lines: invoices,
      sum_applied_to_bills: sumAlloc,
      remainder_to_advance: remainderToAdvance,
      fifo_or_client_lines: allocationMeta ? "server_fifo" : "client_lines",
    });

    const previousBalance = await getSupplierLedgerBalance(
      supplierNoResolved,
      facility,
    );

    let seqNum = Date.now();
    try {
      seqNum = await getAndUpdateNumber("SAP", facility);
    } catch (e) {
      console.warn("supplierAdvancePayment numberGen:", e.message);
    }
    const referenceNumber = `SAP-${seqNum}`;

    const ledgerEntries = [];
    let amountAppliedToPayable = 0;
    let remainingAmount = amountPaidNum;

    const stagedDocs = Array.isArray(attachmentsFromBody)
      ? attachmentsFromBody.filter((d) => d && (d.file_path || d.url))
      : [];
    if (stagedDocs.length) {
      await db.sequelize.query(
        `CREATE TABLE IF NOT EXISTS payment_documents (
          id INT AUTO_INCREMENT PRIMARY KEY,
          reference_number VARCHAR(100) NOT NULL,
          facilityId VARCHAR(50) NOT NULL,
          document_name VARCHAR(255) NOT NULL,
          file_path VARCHAR(1000) NOT NULL,
          original_name VARCHAR(255) NULL,
          file_size INT NULL,
          mime_type VARCHAR(100) NULL,
          uploaded_by VARCHAR(100) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_pay_docs_ref (reference_number, facilityId)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );
    }

    const result = await db.sequelize.transaction(async (t) => {
      // Credit bank/cash (money out) — one leg per split, or single total
      if (resolvedSplits.length > 0) {
        for (const split of resolvedSplits) {
          ledgerEntries.push({
            account_code: split.headCode,
            account_subhead:
              split.account.subhead ||
              split.account.parent_code ||
              String(split.headCode).substring(0, 6),
            dr: 0,
            cr: split.amount,
            account_description:
              split.accountDesc || split.account.description || "Bank/Cash",
            transaction_description: `${narration || "Supplier advance payment"} (${split.mode}) — ${supplierName}`,
            type: "bank",
            reference_number: referenceNumber,
            bank_account_id: split.bankId,
            mode_of_payment: split.mode,
          });
        }
      } else {
        ledgerEntries.push({
          account_code: modCode,
          account_subhead: bankAccountRow.subhead || modCode.substring(0, 6),
          dr: 0,
          cr: amountPaidNum,
          account_description: bankAccountRow.description || "Bank",
          transaction_description: `${narration || "Supplier advance payment"} — ${supplierName}`,
          type: "bank",
          reference_number: referenceNumber,
          bank_account_id: resolvedBankAccountId,
          mode_of_payment: mode_of_payment || "cash",
        });
      }

      if (invoices.length > 0) {
        for (const inv of invoices) {
          const { invoice_ref, amount_paid: amtApply } = inv;
          const applicationAmount = Math.min(
            parseFloat(amtApply) || 0,
            remainingAmount,
          );
          if (applicationAmount <= 0) continue;

          ledgerEntries.push({
            account_code: payableCodeUse,
            account_subhead:
              payableAccount.subhead || payableCodeUse.substring(0, 6),
            dr: applicationAmount,
            cr: 0,
            account_description: payableAccount.description || "Accounts Payable",
            transaction_description: `${narration || "Payment"} ${invoice_ref} — ${supplierName}`,
            type: "payment",
            reference_number: invoice_ref,
            bank_account_id: resolvedBankAccountId,
          });

          amountAppliedToPayable += applicationAmount;
          remainingAmount -= applicationAmount;
          if (remainingAmount <= 0) break;
        }
      } else {
        const applyGeneral = Math.min(
          remainingAmount,
          Math.max(0, previousBalance > 0 ? previousBalance : 0),
        );
        if (applyGeneral > 0) {
          ledgerEntries.push({
            account_code: payableCodeUse,
            account_subhead:
              payableAccount.subhead || payableCodeUse.substring(0, 6),
            dr: applyGeneral,
            cr: 0,
            account_description: payableAccount.description || "Accounts Payable",
            transaction_description: `${narration || "Supplier payment"} — ${supplierName}`,
            type: "payment",
            reference_number: referenceNumber,
            bank_account_id: resolvedBankAccountId,
          });
          amountAppliedToPayable += applyGeneral;
          remainingAmount -= applyGeneral;
        }
      }

      let advancePosted = 0;
      if (remainingAmount > 0) {
        advancePosted = remainingAmount;
        ledgerEntries.push({
          account_code: accrualCodeUse,
          account_subhead:
            accruedAccount.subhead || accrualCodeUse.substring(0, 6),
          dr: remainingAmount,
          cr: 0,
          account_description:
            accruedAccount.description || "Supplier advance / prepaid",
          transaction_description: `Supplier advance — ${supplierName}`,
          type: "accrued",
          reference_number: referenceNumber,
          bank_account_id: resolvedBankAccountId,
        });
      }

      // Do not insert into `invoices`: advance payments are recorded via general_ledger + supplier_entry only.

      for (const entry of ledgerEntries) {
        // Only payable-side entries belong to the supplier's ledger.
        // The bank/cash credit entry (type='bank') should NOT carry the
        // supplier ID as transaction_ref — it belongs to the cash/bank ledger only.
        const entryTransactionRef =
          entry.type === "bank" ? "" : supplierNoResolved;

        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: entry.account_code,
            account_subhead: entry.account_subhead || 0,
            dr: entry.dr,
            cr: entry.cr,
            account_description: entry.account_description,
            transaction_description: entry.transaction_description,
            reference_number: entry.reference_number || referenceNumber,
            purpose_of_payment: narration || "Supplier advance payment",
            payee: supplierName,
            bank_account_id: entry.bank_account_id,
            cheque_no: cheque_number || null,
            mode_of_payment: entry.mode_of_payment || mode_of_payment || "cash",
            created_by: userId,
            facility_id: facility,
            status: "paid",
            type: entry.type,
            transaction_ref: entryTransactionRef,
            created_at: new Date(),
            updated_at: new Date(),
          },
          { transaction: t },
        );
      }

      await SupplierEntry.create(
        {
          supplier_number: supplierNoResolved,
          description: narration || `Supplier advance payment — ${supplierName}`,
          qty_in: 1,
          qty_out: 0,
          cost: amountPaidNum,
          facilityId: facility,
          mode_of_payment: mode_of_payment || "cash",
          bank_account_id: resolvedBankAccountId || null,
          transaction_date: transactionDate,
          receiptNo: referenceNumber,
          type: "payment",
          line_of_business: lineOfBusinessString,
          created_by: userId,
          created_at: new Date(),
        },
        { transaction: t },
      );

      if (stagedDocs.length) {
        for (const doc of stagedDocs) {
          const file_path = doc.file_path || doc.url;
          if (!file_path) continue;
          await db.sequelize.query(
            `INSERT INTO payment_documents
              (reference_number, facilityId, document_name, file_path, original_name, file_size, mime_type, uploaded_by)
             VALUES
              (:reference_number, :facilityId, :document_name, :file_path, :original_name, :file_size, :mime_type, :uploaded_by)`,
            {
              replacements: {
                reference_number: referenceNumber,
                facilityId: facility,
                document_name:
                  doc.document_name ||
                  doc.original_name ||
                  doc.name ||
                  "document",
                file_path,
                original_name: doc.original_name || doc.name || "",
                file_size: doc.file_size || doc.size || null,
                mime_type: doc.mime_type || null,
                uploaded_by: userId || "",
              },
              transaction: t,
            },
          );
        }
      }

      return {
        reference_number: referenceNumber,
        amount_paid: amountPaidNum,
        appliedToPayable: amountAppliedToPayable,
        advanceAmount: advancePosted,
        billsSettled: invoices.length,
      };
    });

    await recordActivity({
      facilityId: facility,
      userId: pickActor(req) || userId,
      action: "create",
      entityType: "supplier_payment",
      entityId: result.reference_number,
      entityLabel: supplierName,
      after: result,
      remark: narration || "Supplier advance payment recorded",
      meta: {
        supplier_number: supplierNoResolved,
        bills: invoices.map((i) => i.invoice_ref),
      },
    });

    const payload = {
      success: true,
      data: result,
      message: "Supplier advance payment recorded successfully",
    };
    if (allocationMeta) payload.allocation = allocationMeta;

    return res.status(201).json(payload);
  } catch (error) {
    console.error("createSupplierAdvancePayment:", error);
    return res.status(500).json({
      error: "Failed to record supplier advance payment",
      details:
        process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

/** Payment history — all suppliers or filtered by supplierNo. */
function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Bill payments are stored on the bill reference, not the SAP receipt.
 * They belong to this receipt when they were posted with it (same supplier, a few seconds apart).
 */
async function findAssignedBillPayments(facilityId, receiptNo, supplierNo, createdAt) {
  const createdAtSql = createdAt
    ? new Date(createdAt).toISOString().slice(0, 19).replace("T", " ")
    : null;
  if (!facilityId || !receiptNo || !supplierNo || !createdAtSql) return [];
  return db.sequelize.query(
    `SELECT transaction_id, reference_number, dr, transaction_description, account_code, created_at
     FROM general_ledger
     WHERE facility_id = :facilityId
       AND LOWER(type) = 'payment'
       AND transaction_ref = :supplierNo
       AND reference_number <> :receiptNo
       AND reference_number IS NOT NULL
       AND TRIM(reference_number) <> ''
       AND created_at BETWEEN DATE_SUB(:createdAt, INTERVAL 30 SECOND)
                          AND DATE_ADD(:createdAt, INTERVAL 30 SECOND)`,
    {
      replacements: {
        facilityId,
        supplierNo,
        receiptNo,
        createdAt: createdAtSql,
      },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
}

function groupAssignedBills(rows) {
  const byRef = new Map();
  for (const row of rows || []) {
    const ref = String(row.reference_number || "").trim();
    if (!ref) continue;
    const prev = byRef.get(ref) || {
      bill_ref: ref,
      amount: 0,
      description: "",
      transaction_ids: [],
    };
    prev.amount = roundMoney(prev.amount + (parseFloat(row.dr) || 0));
    if (!prev.description && row.transaction_description) {
      prev.description = row.transaction_description;
    }
    prev.transaction_ids.push(row.transaction_id);
    byRef.set(ref, prev);
  }
  return [...byRef.values()];
}

function releaseAssignedAmounts(outstandingRows, assignedRows) {
  const released = new Map();
  for (const row of assignedRows || []) {
    const ref = String(row.reference_number || row.bill_ref || "").trim();
    if (!ref) continue;
    released.set(
      ref,
      roundMoney((released.get(ref) || 0) + (parseFloat(row.dr ?? row.amount) || 0)),
    );
  }
  return (outstandingRows || []).map((row) => {
    const extra = released.get(row.invoice_ref) || 0;
    if (extra <= 0) return row;
    const totalPaid = roundMoney(
      Math.max(0, (parseFloat(row.total_paid) || 0) - extra),
    );
    const amountDue = roundMoney(
      Math.max(0, (parseFloat(row.amount) || 0) - totalPaid),
    );
    let status = "Unpaid";
    if (totalPaid + 0.000001 >= (parseFloat(row.amount) || 0) && (parseFloat(row.amount) || 0) > 0) {
      status = "Paid";
    } else if (totalPaid > 0) {
      status = "Partially Paid";
    }
    return {
      ...row,
      total_paid: totalPaid,
      amount_due: amountDue,
      status,
    };
  });
}

exports.getSupplierPaymentForEdit = async (req, res) => {
  try {
    const facilityId = req.query.facilityId;
    const receiptNo = String(req.query.receiptNo || "").trim();
    if (!facilityId || !receiptNo) {
      return res.status(400).json({
        success: false,
        error: "facilityId and receiptNo are required",
      });
    }
    const entries = await SupplierEntry.findAll({
      where: { facilityId, receiptNo },
      raw: true,
    });
    if (!entries.length) {
      return res.status(404).json({ success: false, error: "Payment not found" });
    }
    const supplier = await SuppliersInfo.findOne({
      where: {
        supplier_number: entries[0].supplier_number,
        facilityId,
      },
      raw: true,
    });
    const bankLines = await GeneralLedger.findAll({
      where: {
        facility_id: facilityId,
        reference_number: receiptNo,
        type: "bank",
      },
      raw: true,
    });
    const amount = entries.reduce(
      (sum, entry) => sum + (parseFloat(entry.cost) || 0),
      0,
    );
    const assignedRows = await findAssignedBillPayments(
      facilityId,
      receiptNo,
      entries[0].supplier_number,
      entries[0].created_at || entries[0].transaction_date,
    );
    const assignments = groupAssignedBills(assignedRows).map((row) => ({
      bill_ref: row.bill_ref,
      amount: row.amount,
      description: row.description,
    }));
    return res.json({
      success: true,
      payment: {
        receipt_no: receiptNo,
        supplier_number: entries[0].supplier_number,
        supplier_name: supplier?.supplier_name || entries[0].supplier_number,
        amount,
        date: entries[0].transaction_date || entries[0].created_at,
        description: entries[0].description || "",
        mode_of_payment: entries[0].mode_of_payment || "",
        bank_account_id: entries[0].bank_account_id || "",
        bank_lines: bankLines.map((line) => ({
          mode: line.mode_of_payment || "",
          amount: parseFloat(line.cr) || 0,
          bank_account_id: line.bank_account_id || "",
          account_code: line.account_code || "",
        })),
        assignments,
      },
    });
  } catch (error) {
    console.error("getSupplierPaymentForEdit:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to load payment",
    });
  }
};

/**
 * Edit a Pay Bills payment (SAP-). Amount, date, mode, and vendor update the
 * original receipt. If the payment is already applied to bills, the client
 * can disconnect those bills and apply the same receipt again.
 * POST /api/v1/update-supplier-payment
 */
exports.updateSupplierPayment = async (req, res) => {
  const {
    facilityId,
    userId,
    receipt_no,
    supplier_number,
    supplier_no,
    transaction_date,
    amount_paid,
    narration,
    mode_of_payment,
    accountHead,
    bankAccount,
    payment_splits: paymentSplitsFromBody,
    cheque_number,
    payable_code,
    payable_accural_code,
    invoices: invoicesFromBody,
    disconnect,
    allocation_order,
  } = req.body;

  const facility = facilityId;
  const receiptNo = String(receipt_no || "").trim();
  const supplierNoResolved = String(supplier_number || supplier_no || "").trim();
  if (!/^SAP[-_]/i.test(receiptNo)) {
    return res.status(400).json({
      success: false,
      error: "Only a Pay Bills payment (SAP-) can be edited.",
    });
  }
  if (!facility) {
    return res.status(400).json({ success: false, error: "facilityId is required" });
  }
  if (!userId) {
    return res.status(400).json({ success: false, error: "userId is required" });
  }
  if (!supplierNoResolved) {
    return res.status(400).json({ success: false, error: "supplier_number is required" });
  }

  const paymentSplits = Array.isArray(paymentSplitsFromBody)
    ? paymentSplitsFromBody
        .map((split) => ({
          mode: String(split?.mode || "").toLowerCase().trim(),
          amount: parseAmount(split?.amount),
          accountHead: split?.accountHead || null,
          bankAccount: split?.bankAccount || null,
        }))
        .filter((split) => split.amount != null && split.amount > 0)
    : [];
  const amountPaidNum =
    paymentSplits.length > 0
      ? roundMoney(paymentSplits.reduce((sum, split) => sum + split.amount, 0))
      : parseAmount(amount_paid);
  if (amountPaidNum == null || amountPaidNum <= 0) {
    return res.status(400).json({ success: false, error: "Valid amount_paid is required" });
  }

  let normalizedTxDate;
  try {
    normalizedTxDate = validatePostingDate(transaction_date || new Date(), {
      field: "transaction_date",
    });
  } catch (dateErr) {
    return res.status(400).json({ success: false, error: dateErr.message });
  }

  try {
    const entries = await SupplierEntry.findAll({
      where: { facilityId: facility, receiptNo },
    });
    if (!entries.length) {
      return res.status(404).json({ success: false, error: "Payment not found" });
    }
    const oldSupplier = String(entries[0].supplier_number || "").trim();
    const oldAmount = roundMoney(
      entries.reduce((sum, entry) => sum + (parseFloat(entry.cost) || 0), 0),
    );
    if (oldAmount <= 0) {
      return res.status(400).json({ success: false, error: "Payment amount is empty" });
    }

    const receiptLines = await GeneralLedger.findAll({
      where: { facility_id: facility, reference_number: receiptNo },
    });
    const bankLines = receiptLines.filter(
      (line) => String(line.type || "").toLowerCase() === "bank" || Number(line.cr) > 0,
    );
    let debitLines = receiptLines.filter((line) => Number(line.dr) > 0.009);
    const bankTotal = roundMoney(
      bankLines.reduce((sum, line) => sum + (parseFloat(line.cr) || 0), 0),
    );
    let debitTotal = roundMoney(
      debitLines.reduce((sum, line) => sum + (parseFloat(line.dr) || 0), 0),
    );
    const createdAt = entries[0].created_at || entries[0].transaction_date;
    const createdAtSql = createdAt
      ? new Date(createdAt).toISOString().slice(0, 19).replace("T", " ")
      : null;
    const assignedRows = await findAssignedBillPayments(
      facility,
      receiptNo,
      oldSupplier,
      createdAt,
    );
    const wantsDisconnect =
      disconnect === true ||
      disconnect === "true" ||
      disconnect === 1 ||
      disconnect === "1";

    if (Math.abs(debitTotal - oldAmount) > 0.05 && assignedRows.length) {
      const extra = await GeneralLedger.findAll({
        where: { transaction_id: assignedRows.map((row) => row.transaction_id) },
      });
      debitLines = debitLines.concat(extra);
      debitTotal = roundMoney(
        debitLines.reduce((sum, line) => sum + (parseFloat(line.dr) || 0), 0),
      );
    }

    if (Math.abs(bankTotal - oldAmount) > 0.05 || Math.abs(debitTotal - oldAmount) > 0.05) {
      return res.status(400).json({
        success: false,
        error: "This payment was applied to bills in a way that can't be edited.",
      });
    }

    const sameSupplier = oldSupplier === supplierNoResolved;
    const siblingBillLines = debitLines.filter(
      (line) => String(line.reference_number || "") !== receiptNo,
    );
    if (!wantsDisconnect && !sameSupplier && siblingBillLines.length) {
      return res.status(400).json({
        success: false,
        error: "Disconnect this payment from its bills before changing the vendor.",
      });
    }

    const oldAccrued = roundMoney(
      debitLines
        .filter((line) => String(line.type || "").toLowerCase() === "accrued")
        .reduce((sum, line) => sum + (parseFloat(line.dr) || 0), 0),
    );
    const ratio = amountPaidNum / oldAmount;
    const newAccrued = roundMoney(oldAccrued * ratio);
    if (
      !(wantsDisconnect && assignedRows.length) &&
      (newAccrued + 0.01 < oldAccrued || (!sameSupplier && oldAccrued > 0.01))
    ) {
      const available = await getAvailableSupplierAdvance(facility, oldSupplier);
      const needed = !sameSupplier ? oldAccrued : oldAccrued - newAccrued;
      if (available + 0.01 < needed) {
        return res.status(400).json({
          success: false,
          error: `Vendor advance already used. Only ₦${Number(available).toLocaleString()} can be changed.`,
        });
      }
    }

    const supplier = await SuppliersInfo.findOne({
      where: { supplier_number: supplierNoResolved, facilityId: facility },
    });
    if (!supplier) {
      return res.status(404).json({ success: false, error: "Supplier not found" });
    }
    const supplierName = supplier.supplier_name || supplierNoResolved;

    const resolvedSplits = [];
    if (paymentSplits.length > 0) {
      for (const split of paymentSplits) {
        const isCash = split.mode === "cash";
        let headCode = null;
        let bankId = null;
        let accountDesc = "";
        if (isCash) {
          headCode = split.accountHead?.head || accountHead?.head;
          accountDesc = split.accountHead?.description || accountHead?.description || "";
          if (!headCode) {
            return res.status(400).json({
              success: false,
              error: "Cash account is required for the cash portion",
            });
          }
          bankId = headCode;
        } else {
          const bankIdRaw = split.bankAccount?.id || bankAccount?.id;
          if (!bankIdRaw) {
            return res.status(400).json({
              success: false,
              error: "Bank account is required for the transfer portion",
            });
          }
          const ba = await db.bank_account.findOne({
            where: { id: bankIdRaw, facilityId: facility, status: "active" },
          });
          if (!ba) {
            return res.status(404).json({
              success: false,
              error: "Bank account not found or inactive",
            });
          }
          headCode = ba.head;
          bankId = ba.id;
          accountDesc = ba.account_name || ba.bank_name || "";
        }
        const acct = await resolvePostingAccountHead(facility, headCode);
        if (!acct) {
          return res.status(404).json({
            success: false,
            error: `Cash/Bank account not found: ${headCode}`,
          });
        }
        resolvedSplits.push({
          mode: isCash ? "cash" : "bank",
          amount: split.amount,
          account: acct,
          bankId,
          accountDesc,
          headCode,
        });
      }
    } else {
      const mode = String(mode_of_payment || "cash").toLowerCase().trim();
      const isCash = mode === "cash" || mode === "c";
      let headCode = null;
      let bankId = null;
      let accountDesc = "";
      let storedMode = "cash";
      if (isCash) {
        headCode = accountHead?.head;
        accountDesc = accountHead?.description || "";
        bankId = headCode;
        if (!headCode) {
          return res.status(400).json({
            success: false,
            error: "Cash account is required",
          });
        }
      } else {
        if (!bankAccount?.id) {
          return res.status(400).json({
            success: false,
            error: "Bank account is required",
          });
        }
        const ba = await db.bank_account.findOne({
          where: { id: bankAccount.id, facilityId: facility, status: "active" },
        });
        if (!ba) {
          return res.status(404).json({
            success: false,
            error: "Bank account not found or inactive",
          });
        }
        headCode = ba.head;
        bankId = ba.id;
        accountDesc = ba.account_name || ba.bank_name || "";
        storedMode = mode === "card" ? "card" : mode === "cheque" ? "cheque" : "bank";
      }
      const acct = await resolvePostingAccountHead(facility, headCode);
      if (!acct) {
        return res.status(404).json({
          success: false,
          error: `Cash/Bank account not found: ${headCode}`,
        });
      }
      resolvedSplits.push({
        mode: storedMode,
        amount: amountPaidNum,
        account: acct,
        bankId,
        accountDesc,
        headCode,
      });
    }

    const note =
      String(narration || "").trim() ||
      String(entries[0].description || "").trim() ||
      `Supplier payment ${receiptNo}`;
    const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);
    const payee = String(supplierName).slice(0, 50);
    const combinedMode =
      resolvedSplits.length > 1 ? "cash+transfer" : resolvedSplits[0].mode;
    const primaryBankId = resolvedSplits[0]?.bankId || null;

    if (wantsDisconnect && assignedRows.length) {
      const payableCodeUse = payable_code || supplier.payable_code;
      const accrualCodeUse =
        payable_accural_code ||
        supplier.payable_accural_code ||
        supplier.payable_accrual_code;
      if (!payableCodeUse || !accrualCodeUse) {
        return res.status(400).json({
          success: false,
          error: "Payable code and payable accrual code are required",
        });
      }
      const payableAccount = await resolvePostingAccountHead(facility, payableCodeUse);
      const accruedAccount = await resolvePostingAccountHead(facility, accrualCodeUse);
      if (!payableAccount) {
        return res.status(404).json({
          success: false,
          error: `Payable account not found: ${payableCodeUse}`,
        });
      }
      if (!accruedAccount) {
        return res.status(404).json({
          success: false,
          error: `Payable accrual / advance account not found: ${accrualCodeUse}`,
        });
      }

      const outstandingRows = releaseAssignedAmounts(
        await loadOutstandingPurchaseInvoices(supplierNoResolved, facility),
        assignedRows,
      );
      const openBills = outstandingRows.filter((row) => row.amount_due > 0.000001);
      const dueByRef = new Map(openBills.map((row) => [row.invoice_ref, row.amount_due]));
      let invoices = Array.isArray(invoicesFromBody)
        ? invoicesFromBody
            .map((row) => ({
              invoice_ref: String(row?.invoice_ref || row?.reference_number || "").trim(),
              amount_paid: parseAmount(row?.amount_paid),
            }))
            .filter((row) => row.invoice_ref && row.amount_paid > 0)
        : [];
      if (invoices.length === 0) {
        const fifo = buildFifoPurchaseAllocations(
          openBills,
          amountPaidNum,
          allocation_order,
        );
        invoices = fifo.invoices;
      } else {
        const check = validateLinesAgainstOutstanding(invoices, dueByRef);
        if (check.error) {
          return res.status(400).json({ success: false, error: check.error });
        }
      }
      const sumAlloc = roundMoney(
        invoices.reduce((sum, row) => sum + (parseFloat(row.amount_paid) || 0), 0),
      );
      if (sumAlloc > amountPaidNum + 0.02) {
        return res.status(400).json({
          success: false,
          error: "Sum of bill allocations cannot exceed total amount paid",
        });
      }
      const totalOutstanding = roundMoney(
        openBills.reduce((sum, row) => sum + (parseFloat(row.amount_due) || 0), 0),
      );
      if (totalOutstanding > 0.02 && invoices.length > 0) {
        const requiredOnBills = Math.min(amountPaidNum, totalOutstanding);
        if (sumAlloc + 0.02 < requiredOnBills) {
          return res.status(400).json({
            success: false,
            error: `Apply the full payment to outstanding bills. At least ${requiredOnBills.toFixed(2)} is required on bill lines.`,
          });
        }
      }
      const remainderToAdvance = roundMoney(Math.max(0, amountPaidNum - sumAlloc));
      if (remainderToAdvance + 0.01 < oldAccrued || (!sameSupplier && oldAccrued > 0.01)) {
        const available = await getAvailableSupplierAdvance(facility, oldSupplier);
        const needed = !sameSupplier ? oldAccrued : oldAccrued - remainderToAdvance;
        if (available + 0.01 < needed) {
          return res.status(400).json({
            success: false,
            error: `Vendor advance already used. Only ₦${Number(available).toLocaleString()} can be changed.`,
          });
        }
      }

      const assignedIds = assignedRows.map((row) => row.transaction_id);
      await db.sequelize.transaction(async (t) => {
        if (assignedIds.length) {
          await GeneralLedger.destroy({
            where: { transaction_id: assignedIds },
            transaction: t,
          });
        }
        await GeneralLedger.destroy({
          where: {
            facility_id: facility,
            reference_number: receiptNo,
            type: ["accrued", "payment"],
          },
          transaction: t,
        });

        const stampedIds = [];
        let remainingAmount = amountPaidNum;
        for (const inv of invoices) {
          const applicationAmount = Math.min(
            parseFloat(inv.amount_paid) || 0,
            remainingAmount,
          );
          if (applicationAmount <= 0) continue;
          const created = await GeneralLedger.create(
            {
              transaction_date: transactionDate,
              account_code: payableCodeUse,
              account_subhead:
                payableAccount.subhead || String(payableCodeUse).substring(0, 6),
              dr: applicationAmount,
              cr: 0,
              account_description: payableAccount.description || "Accounts Payable",
              transaction_description: `${note || "Payment"} ${inv.invoice_ref} — ${supplierName}`.slice(0, 255),
              reference_number: inv.invoice_ref,
              purpose_of_payment: note.slice(0, 150),
              payee,
              bank_account_id: primaryBankId,
              cheque_no: cheque_number || null,
              mode_of_payment: String(combinedMode).slice(0, 20),
              created_by: entries[0].created_by || userId,
              facility_id: facility,
              status: "paid",
              type: "payment",
              transaction_ref: supplierNoResolved,
            },
            { transaction: t },
          );
          stampedIds.push(created.transaction_id);
          remainingAmount = roundMoney(remainingAmount - applicationAmount);
          if (remainingAmount <= 0) break;
        }
        if (remainingAmount > 0.009) {
          const created = await GeneralLedger.create(
            {
              transaction_date: transactionDate,
              account_code: accrualCodeUse,
              account_subhead:
                accruedAccount.subhead || String(accrualCodeUse).substring(0, 6),
              dr: remainingAmount,
              cr: 0,
              account_description:
                accruedAccount.description || "Supplier advance / prepaid",
              transaction_description: `Supplier advance — ${supplierName}`.slice(0, 255),
              reference_number: receiptNo,
              purpose_of_payment: note.slice(0, 150),
              payee,
              bank_account_id: primaryBankId,
              cheque_no: cheque_number || null,
              mode_of_payment: String(combinedMode).slice(0, 20),
              created_by: entries[0].created_by || userId,
              facility_id: facility,
              status: "paid",
              type: "accrued",
              transaction_ref: supplierNoResolved,
            },
            { transaction: t },
          );
          stampedIds.push(created.transaction_id);
        }
        if (stampedIds.length && createdAtSql) {
          await db.sequelize.query(
            `UPDATE general_ledger
             SET created_at = :createdAt
             WHERE transaction_id IN (:ids)`,
            {
              replacements: { createdAt: createdAtSql, ids: stampedIds },
              transaction: t,
            },
          );
        }

        await GeneralLedger.destroy({
          where: {
            facility_id: facility,
            reference_number: receiptNo,
            type: "bank",
          },
          transaction: t,
        });
        for (const split of resolvedSplits) {
          const headCode = split.headCode || split.account.head || split.account.code;
          await GeneralLedger.create(
            {
              transaction_date: transactionDate,
              account_code: headCode,
              account_subhead:
                split.account.subhead ||
                split.account.parent_code ||
                String(headCode).substring(0, 6),
              dr: 0,
              cr: split.amount,
              account_description:
                split.accountDesc || split.account.description || "Bank/Cash",
              transaction_description: `${note} (${split.mode}) — ${supplierName}`,
              reference_number: receiptNo,
              purpose_of_payment: note.slice(0, 150),
              payee,
              bank_account_id: split.bankId || null,
              cheque_no: cheque_number || null,
              mode_of_payment: String(split.mode).slice(0, 20),
              created_by: entries[0].created_by || userId,
              facility_id: facility,
              status: "paid",
              type: "bank",
              transaction_ref: "",
            },
            { transaction: t },
          );
        }

        const first = entries[0];
        await first.update(
          {
            supplier_number: supplierNoResolved,
            description: note.slice(0, 255),
            cost: amountPaidNum,
            mode_of_payment: combinedMode,
            bank_account_id: primaryBankId,
            transaction_date: transactionDate,
          },
          { transaction: t },
        );
        if (entries.length > 1) {
          await SupplierEntry.destroy({
            where: {
              entry_id: entries.slice(1).map((entry) => entry.entry_id),
            },
            transaction: t,
          });
        }
      });

      return res.json({
        success: true,
        message: `${receiptNo} disconnected and applied again`,
        data: {
          reference_number: receiptNo,
          amount_paid: amountPaidNum,
          supplier_number: supplierNoResolved,
          disconnected: true,
          applied_to: invoices.map((row) => ({
            bill_ref: row.invoice_ref,
            amount: row.amount_paid,
          })),
          advance_amount: remainderToAdvance,
        },
      });
    }

    await db.sequelize.transaction(async (t) => {
      let allocated = 0;
      for (let index = 0; index < debitLines.length; index += 1) {
        const line = debitLines[index];
        const isLast = index === debitLines.length - 1;
        const nextDr = isLast
          ? roundMoney(amountPaidNum - allocated)
          : roundMoney((parseFloat(line.dr) || 0) * ratio);
        allocated = roundMoney(allocated + nextDr);
        await line.update(
          {
            dr: nextDr,
            transaction_date: transactionDate,
            payee,
            purpose_of_payment: note.slice(0, 150),
            transaction_ref: supplierNoResolved,
            mode_of_payment: String(combinedMode).slice(0, 20),
          },
          { transaction: t },
        );
      }

      await GeneralLedger.destroy({
        where: {
          facility_id: facility,
          reference_number: receiptNo,
          type: "bank",
        },
        transaction: t,
      });

      for (const split of resolvedSplits) {
        const headCode = split.headCode || split.account.head || split.account.code;
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: headCode,
            account_subhead:
              split.account.subhead ||
              split.account.parent_code ||
              String(headCode).substring(0, 6),
            dr: 0,
            cr: split.amount,
            account_description:
              split.accountDesc || split.account.description || "Bank/Cash",
            transaction_description: `${note} (${split.mode}) — ${supplierName}`,
            reference_number: receiptNo,
            purpose_of_payment: note.slice(0, 150),
            payee,
            bank_account_id: split.bankId || null,
            cheque_no: cheque_number || null,
            mode_of_payment: String(split.mode).slice(0, 20),
            created_by: entries[0].created_by || userId,
            facility_id: facility,
            status: "paid",
            type: "bank",
            transaction_ref: "",
          },
          { transaction: t },
        );
      }

      const first = entries[0];
      await first.update(
        {
          supplier_number: supplierNoResolved,
          description: note.slice(0, 255),
          cost: amountPaidNum,
          mode_of_payment: combinedMode,
          bank_account_id: primaryBankId,
          transaction_date: transactionDate,
        },
        { transaction: t },
      );
      if (entries.length > 1) {
        await SupplierEntry.destroy({
          where: {
            entry_id: entries.slice(1).map((entry) => entry.entry_id),
          },
          transaction: t,
        });
      }
    });

    return res.json({
      success: true,
      message: `${receiptNo} updated`,
      data: {
        reference_number: receiptNo,
        amount_paid: amountPaidNum,
        supplier_number: supplierNoResolved,
      },
    });
  } catch (error) {
    console.error("updateSupplierPayment:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to update payment",
    });
  }
};

/**
 * Delete a Pay Bills payment (SAP-). Removes the receipt, its cash/bank and
 * advance lines, and the bill lines posted with it so those bills are unpaid again.
 * POST /api/v1/delete-supplier-payment
 */
exports.deleteSupplierPayment = async (req, res) => {
  const { facilityId, userId, receipt_no, receiptNo: receiptFromBody } = req.body || {};
  const facility = facilityId;
  const receiptNo = String(receipt_no || receiptFromBody || "").trim();
  if (!/^SAP[-_]/i.test(receiptNo)) {
    return res.status(400).json({
      success: false,
      error: "Only a Pay Bills payment (SAP-) can be deleted.",
    });
  }
  if (!facility) {
    return res.status(400).json({ success: false, error: "facilityId is required" });
  }
  if (!userId) {
    return res.status(400).json({ success: false, error: "userId is required" });
  }

  try {
    const entries = await SupplierEntry.findAll({
      where: { facilityId: facility, receiptNo },
    });
    if (!entries.length) {
      return res.status(404).json({ success: false, error: "Payment not found" });
    }

    const supplierNo = String(entries[0].supplier_number || "").trim();
    const oldAmount = roundMoney(
      entries.reduce((sum, entry) => sum + (parseFloat(entry.cost) || 0), 0),
    );
    const receiptLines = await GeneralLedger.findAll({
      where: { facility_id: facility, reference_number: receiptNo },
    });
    const createdAt = entries[0].created_at || entries[0].transaction_date;
    const assignedRows = await findAssignedBillPayments(
      facility,
      receiptNo,
      supplierNo,
      createdAt,
    );

    const bankTotal = roundMoney(
      receiptLines
        .filter(
          (line) =>
            String(line.type || "").toLowerCase() === "bank" || Number(line.cr) > 0,
        )
        .reduce((sum, line) => sum + (parseFloat(line.cr) || 0), 0),
    );
    const debitLines = receiptLines.filter((line) => Number(line.dr) > 0.009);
    let debitTotal = roundMoney(
      debitLines.reduce((sum, line) => sum + (parseFloat(line.dr) || 0), 0),
    );
    if (Math.abs(debitTotal - oldAmount) > 0.05 && assignedRows.length) {
      debitTotal = roundMoney(
        debitTotal +
          assignedRows.reduce((sum, row) => sum + (parseFloat(row.dr) || 0), 0),
      );
    }
    if (
      Math.abs(bankTotal - oldAmount) > 0.05 ||
      Math.abs(debitTotal - oldAmount) > 0.05
    ) {
      return res.status(400).json({
        success: false,
        error: "This payment was applied to bills in a way that can't be deleted.",
      });
    }

    const oldAccrued = roundMoney(
      debitLines
        .filter((line) => String(line.type || "").toLowerCase() === "accrued")
        .reduce((sum, line) => sum + (parseFloat(line.dr) || 0), 0),
    );
    if (oldAccrued > 0.01) {
      const availableAccrued = await getAccruedSupplierAdvance(facility, supplierNo);
      if (availableAccrued + 0.01 < oldAccrued) {
        return res.status(400).json({
          success: false,
          error: `Vendor advance from this payment is already used. Only ₦${Number(availableAccrued).toLocaleString()} is still available.`,
        });
      }
    }

    const assignedIds = assignedRows
      .map((row) => row.transaction_id)
      .filter((id) => id != null);

    await db.sequelize.transaction(async (t) => {
      if (assignedIds.length) {
        await GeneralLedger.destroy({
          where: { transaction_id: assignedIds, facility_id: facility },
          transaction: t,
        });
      }
      await GeneralLedger.destroy({
        where: { facility_id: facility, reference_number: receiptNo },
        transaction: t,
      });
      await SupplierEntry.destroy({
        where: { facilityId: facility, receiptNo },
        transaction: t,
      });
      try {
        await db.sequelize.query(
          `DELETE FROM payment_documents
           WHERE reference_number = :receiptNo AND facilityId = :facilityId`,
          {
            replacements: { receiptNo, facilityId: facility },
            transaction: t,
          },
        );
      } catch (docErr) {
        const msg = String(docErr?.message || "");
        if (!/doesn't exist|does not exist|ER_NO_SUCH_TABLE/i.test(msg)) {
          throw docErr;
        }
      }
    });

    await recordActivity({
      facilityId: facility,
      userId: pickActor(req) || userId,
      action: "delete",
      entityType: "supplier_payment",
      entityId: receiptNo,
      entityLabel: entries[0].description || supplierNo,
      before: {
        receipt_no: receiptNo,
        supplier_number: supplierNo,
        amount: oldAmount,
        bills: assignedRows.map((row) => row.reference_number),
      },
      remark: `${receiptNo} deleted`,
    });

    return res.json({
      success: true,
      message: `${receiptNo} deleted`,
      data: {
        reference_number: receiptNo,
        amount: oldAmount,
        supplier_number: supplierNo,
      },
    });
  } catch (error) {
    console.error("deleteSupplierPayment:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to delete payment",
    });
  }
};

exports.getSupplierAdvanceHistory = async (req, res) => {
  try {
    const {
      supplierNo,
      facilityId,
      limit = 100,
      userId,
      viewAll,
      createdBy,
      date,
      paymentDate: paymentDateQuery,
    } = req.query;
    if (!facilityId) return res.status(400).json({ success: false, message: "facilityId is required" });

    const paymentDateRaw = String(date || paymentDateQuery || "")
      .trim()
      .slice(0, 10);
    const paymentDate = /^\d{4}-\d{2}-\d{2}$/.test(paymentDateRaw)
      ? paymentDateRaw
      : "";

    const rowLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const filterBySupplier = supplierNo && String(supplierNo).trim();
    const actorId = String(userId || pickActor(req) || "").trim();
    const allowedAll = await userCanSeeAllPayBills(facilityId, actorId);
    const requestedAll =
      viewAll === "1" ||
      viewAll === "true" ||
      String(viewAll || "").toLowerCase() === "yes";
    const seeAll = allowedAll && (requestedAll || allowedAll);
    const payerFilter = String(createdBy || "").trim();
    const nameMap = await resolvePayerNames(
      [actorId, payerFilter].filter(Boolean),
      facilityId,
    );
    const filterByCreator = seeAll
      ? Boolean(payerFilter)
      : Boolean(actorId);
    const creatorIds = filterByCreator
      ? idsForPerson(seeAll ? payerFilter : actorId, nameMap)
      : [];
    if (filterByCreator && !creatorIds.length) {
      creatorIds.push(seeAll ? payerFilter : actorId);
    }

    const rows = await db.sequelize.query(
      `SELECT
         se.entry_id,
         se.supplier_number,
         COALESCE(si.supplier_name, se.supplier_number) AS supplier_name,
         se.description,
         se.cost              AS amount,
         se.transaction_date  AS date,
         se.created_at,
         se.type,
         se.mode_of_payment,
         se.receiptNo         AS receipt_no,
         se.link_id,
         se.created_by,
         u.firstname AS payer_firstname,
         u.lastname AS payer_lastname,
         u.username AS payer_username,
         u.email AS payer_email
       FROM supplier_entries se
       LEFT JOIN suppliersinfo si ON si.supplier_number = se.supplier_number AND si.facilityId = se.facilityId
       LEFT JOIN users u
         ON TRIM(CONVERT(u.id USING utf8mb4)) COLLATE utf8mb4_unicode_ci
          = TRIM(CONVERT(se.created_by USING utf8mb4)) COLLATE utf8mb4_unicode_ci
       WHERE se.facilityId = :facilityId
         ${filterBySupplier ? "AND se.supplier_number = :supplierNo" : ""}
         ${
           filterByCreator
             ? "AND TRIM(CONVERT(se.created_by USING utf8mb4)) COLLATE utf8mb4_unicode_ci IN (:creatorIds)"
             : ""
         }
         ${
           paymentDate
             ? "AND DATE(COALESCE(se.transaction_date, se.created_at)) = :paymentDate"
             : ""
         }
         AND (se.type = 'payment' OR se.type IS NULL OR se.type = '')
       ORDER BY se.created_at DESC
       LIMIT :rowLimit`,
      {
        replacements: {
          facilityId,
          ...(filterBySupplier ? { supplierNo: filterBySupplier } : {}),
          ...(filterByCreator ? { creatorIds } : {}),
          ...(paymentDate ? { paymentDate } : {}),
          rowLimit,
        },
        type: db.sequelize.QueryTypes.SELECT,
      },
    );

    let availableAdvance = 0;
    let availableGit = 0;
    let availableCreditNote = 0;
    if (filterBySupplier) {
      availableAdvance = await getAvailableSupplierAdvance(
        facilityId,
        filterBySupplier,
      );
      availableGit = await getAvailableSupplierGoodsInTransit(
        facilityId,
        filterBySupplier,
      );
      availableCreditNote = await getOpenVendorCreditTotal(
        facilityId,
        filterBySupplier,
      );
    }

    let payers = [];
    if (allowedAll) {
      try {
        payers = await db.sequelize.query(
          `SELECT se.created_by AS id
           FROM supplier_entries se
           WHERE se.facilityId = :facilityId
             AND se.created_by IS NOT NULL
             AND TRIM(se.created_by) <> ''
             AND (se.type = 'payment' OR se.type IS NULL OR se.type = '')
           GROUP BY se.created_by
           ORDER BY se.created_by ASC`,
          {
            replacements: { facilityId },
            type: db.sequelize.QueryTypes.SELECT,
          },
        );
      } catch (err) {
        console.warn("getSupplierAdvanceHistory payers:", err.message);
        payers = [];
      }
    }

    const nameIds = [
      ...rows.map((r) => r.created_by),
      ...(payers || []).map((p) => p.id),
    ];
    Object.assign(nameMap, await resolvePayerNames(nameIds, facilityId));

    const labelFor = (id, row = {}) => {
      const key = normPersonId(id);
      return (
        nameMap[key] ||
        personDisplayName({
          firstname: row.payer_firstname || row.firstname,
          lastname: row.payer_lastname || row.lastname,
          username: row.payer_username || row.username,
          email: row.payer_email || row.email,
        }) ||
        ""
      );
    };

    const payerByName = new Map();
    const rememberPayer = (id, name) => {
      const key = normPersonId(id);
      const label = String(name || "").trim();
      if (!key || !label || isUserCodeLabel(label)) return;
      const nk = label.toLowerCase();
      if (!payerByName.has(nk)) payerByName.set(nk, { id: key, name: label });
    };
    for (const p of payers || []) {
      rememberPayer(p.id, labelFor(p.id, p));
    }
    for (const [id, name] of Object.entries(nameMap)) {
      rememberPayer(id, name);
    }

    const mappedRows = rows.map((r) => {
      const receipt = String(r.receipt_no || "").trim();
      const mode = String(r.mode_of_payment || "").trim().toUpperCase();
      let operation = "payment";
      if (/^GIT[-_]/i.test(receipt)) operation = "git_move";
      else if (/^SAD[-_]/i.test(receipt)) operation = "advance_apply";
      else if (/^GWO[-_]/i.test(receipt)) operation = "git_write_off";
      else if (/^R(GIT|SAD|GWO)[-_]/i.test(receipt) || mode === "REVERSE")
        operation = "reverse";
      else if (/^SAP[-_]/i.test(receipt)) operation = "supplier_payment";
      return {
        entry_id:        r.entry_id,
        supplier_no:     r.supplier_number || "",
        supplier_name:   r.supplier_name || r.supplier_number || "",
        date:            r.date || r.created_at,
        receipt_no:      receipt,
        description:     r.description || "",
        amount:          parseFloat(r.amount) || 0,
        mode_of_payment: r.mode_of_payment || "",
        type:            r.type || "",
        link_id:         r.link_id || "",
        operation,
        created_by:      r.created_by || "",
        created_by_name: labelFor(r.created_by, r),
      };
    });
    const resultsWithFlags = await exports.markSupplierHistoryReversible(
      facilityId,
      mappedRows,
    );

    return res.json({
      success: true,
      see_all: allowedAll,
      payers: [...payerByName.values()].sort((a, b) =>
        String(a.name).localeCompare(String(b.name)),
      ),
      results: resultsWithFlags,
      count:             resultsWithFlags.length,
      available_advance: availableAdvance,
      available_deposit: availableAdvance,
      available_credit_note: availableCreditNote,
      available_goods_in_transit: availableGit,
      available_git: availableGit,
    });
  } catch (error) {
    console.error("getSupplierAdvanceHistory:", error);
    return res.status(500).json({ success: false, message: "Error fetching supplier advance history" });
  }
};

/**
 * POST /api/v1/apply-supplier-advance
 * Apply existing supplier deposit/advance to one or more unpaid purchase bills.
 * body: {
 *   facilityId, userId, supplier_no,
 *   applications: [{ invoice_ref, amount }],
 *   transaction_date?, narration?
 * }
 */
exports.applySupplierAdvanceToBills = async (req, res) => {
  const {
    facilityId,
    userId,
    supplier_no,
    supplierNo,
    applications = [],
    narration = "",
    source = "deposit",
  } = req.body;

  const supplierNumber = String(supplier_no || supplierNo || "").trim();
  const actor = userId || pickActor(req);
  const applySource =
    String(source || "deposit").toLowerCase() === "goods_in_transit" ||
    String(source || "").toLowerCase() === "git"
      ? "goods_in_transit"
      : "deposit";
  const consumeType =
    applySource === "goods_in_transit" ? "goods_in_transit" : "accrued";
  const sourceLabel =
    applySource === "goods_in_transit" ? "goods in transit" : "deposit";

  if (!facilityId) {
    return res.status(400).json({ success: false, error: "facilityId is required" });
  }
  if (!actor) {
    return res.status(400).json({ success: false, error: "userId is required" });
  }
  if (!supplierNumber) {
    return res.status(400).json({ success: false, error: "supplier_no is required" });
  }
  if (!Array.isArray(applications) || applications.length === 0) {
    return res.status(400).json({
      success: false,
      error: "applications must be a non-empty array of { invoice_ref, amount }",
    });
  }

  let normalizedTxDate;
  try {
    normalizedTxDate = validatePostingDate(
      req.body.transaction_date || new Date(),
      { field: "transaction_date" },
    );
  } catch (dateErr) {
    return res.status(400).json({ success: false, error: dateErr.message });
  }
  const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);

  try {
    const supplier = await SuppliersInfo.findOne({
      where: { supplier_number: supplierNumber, facilityId },
    });
    if (!supplier) {
      return res.status(404).json({ success: false, error: "Supplier not found" });
    }

    const payableCode = supplier.payable_code;
    const accrualCode =
      supplier.payable_accural_code || supplier.payable_accrual_code;
    if (!payableCode || !accrualCode) {
      return res.status(400).json({
        success: false,
        error:
          "Supplier missing payable_code or payable_accural_code (advance account)",
      });
    }

    const [payableAccount, advanceAccount] = await Promise.all([
      db.AccountCategory.findOne({
        where: { code: payableCode, facility_id: facilityId },
      }),
      db.AccountCategory.findOne({
        where: { code: accrualCode, facility_id: facilityId },
      }),
    ]);
    if (!payableAccount) {
      return res.status(404).json({
        success: false,
        error: `Payable account not found: ${payableCode}`,
      });
    }
    if (!advanceAccount) {
      return res.status(404).json({
        success: false,
        error: `Advance account not found: ${accrualCode}`,
      });
    }

    let sourceAccount = advanceAccount;
    if (applySource === "goods_in_transit") {
      const gitAccount = await resolveGoodsInTransitAccount(facilityId);
      if (!gitAccount) {
        return res.status(404).json({
          success: false,
          error:
            "Goods in Transit account not found in Chart of Accounts. Please add it under Current Assets.",
        });
      }
      sourceAccount = gitAccount;
    }

    const availablePool =
      applySource === "goods_in_transit"
        ? await getAvailableSupplierGoodsInTransit(
            facilityId,
            supplierNumber,
            null,
            sourceAccount.code,
          )
        : await getAvailableSupplierAdvance(facilityId, supplierNumber);

    const cleaned = [];
    let totalApply = 0;
    for (const row of applications) {
      const invoice_ref = String(row.invoice_ref || row.invoiceRef || "").trim();
      const amount = parseAmount(row.amount) ?? 0;
      if (!invoice_ref || amount <= 0) continue;
      cleaned.push({ invoice_ref, amount });
      totalApply += amount;
    }
    if (cleaned.length === 0) {
      return res.status(400).json({
        success: false,
        error: "No valid application amounts provided",
      });
    }
    if (availablePool <= 0) {
      return res.status(400).json({
        success: false,
        error: `No available ${sourceLabel} for supplier ${supplierNumber}`,
        available_deposit:
          applySource === "deposit" ? 0 : undefined,
        available_goods_in_transit:
          applySource === "goods_in_transit" ? 0 : undefined,
      });
    }
    if (totalApply > availablePool + 0.01) {
      return res.status(400).json({
        success: false,
        error: `Apply total (${totalApply}) exceeds available ${sourceLabel} (${availablePool})`,
        available_deposit:
          applySource === "deposit" ? availablePool : undefined,
        available_goods_in_transit:
          applySource === "goods_in_transit" ? availablePool : undefined,
      });
    }

    const referenceNumber = `SAD-${await getAndUpdateNumber("SAD", facilityId)}`;
    const supplierName = supplier.supplier_name || supplierNumber;
    const descBase =
      String(narration || "").trim() ||
      `${sourceLabel === "deposit" ? "Deposit" : "Goods in transit"} applied to bills — ${supplierName}`;

    const applied = await db.sequelize.transaction(async (t) => {
      let remainingPool = availablePool;
      const settled = [];

      for (const { invoice_ref, amount } of cleaned) {
        const invoice = await db.Invoice.findOne({
          where: {
            invoice_ref,
            facility_id: facilityId,
            type: "purchase",
          },
          transaction: t,
        });
        if (!invoice) {
          throw Object.assign(new Error(`Bill ${invoice_ref} not found`), {
            status: 404,
          });
        }
        if (invoice.ref_number !== supplierNumber) {
          throw Object.assign(
            new Error(
              `Bill ${invoice_ref} does not belong to supplier ${supplierNumber}`,
            ),
            { status: 400 },
          );
        }

        const bill = await getBillAmountDue(facilityId, invoice_ref, t);
        const amountDue = parseFloat(bill?.amount_due || 0);
        if (amountDue <= 0.009) {
          throw Object.assign(
            new Error(`Bill ${invoice_ref} is already fully paid`),
            { status: 400 },
          );
        }

        const applyAmt = Math.min(amount, remainingPool, amountDue);
        if (applyAmt <= 0) break;

        // Dr Payable (settle bill)
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: payableAccount.code,
            account_subhead: payableAccount.parent_code || 0,
            dr: applyAmt,
            cr: 0,
            account_description: payableAccount.description,
            transaction_description: `${descBase} — ${invoice_ref}`,
            reference_number: invoice_ref,
            purpose_of_payment: `Apply supplier ${sourceLabel} — ${invoice_ref}`,
            payee: supplierName,
            created_by: actor,
            facility_id: facilityId,
            status: "paid",
            type: "payment",
            transaction_ref: supplierNumber,
          },
          { transaction: t },
        );

        // Cr Advance / GIT CoA (consume source)
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: sourceAccount.code,
            account_subhead: sourceAccount.parent_code || 0,
            dr: 0,
            cr: applyAmt,
            account_description: sourceAccount.description,
            transaction_description: `${descBase} — ${invoice_ref}`,
            reference_number: invoice_ref,
            purpose_of_payment: `Apply supplier ${sourceLabel} — ${invoice_ref}`,
            payee: supplierName,
            created_by: actor,
            facility_id: facilityId,
            status: "paid",
            type: consumeType,
            transaction_ref: supplierNumber,
          },
          { transaction: t },
        );

        await SupplierEntry.create(
          {
            supplier_number: supplierNumber,
            description: `${sourceLabel === "deposit" ? "Deposit" : "GIT"} applied - ${invoice_ref}`,
            qty_in: 0,
            qty_out: 1,
            cost: applyAmt,
            facilityId,
            mode_of_payment:
              applySource === "goods_in_transit" ? "GIT" : "ADVANCE",
            receiptNo: referenceNumber,
            cheque_no: invoice_ref,
            type: "payment",
            link_id: invoice_ref,
            created_by: actor,
            created_at: new Date(),
          },
          { transaction: t },
        );

        remainingPool -= applyAmt;
        settled.push({ invoice_ref, amount: applyAmt });
      }

      return settled;
    });

    const appliedTotal = applied.reduce((s, x) => s + x.amount, 0);

    await recordActivity({
      facilityId,
      userId: actor,
      action: "apply",
      entityType: "supplier_advance",
      entityId: referenceNumber,
      entityLabel: supplierName,
      after: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        source: applySource,
        applied_total: appliedTotal,
        applications: applied,
      },
      remark: descBase,
    });

    return res.status(201).json({
      success: true,
      message: `Applied ${sourceLabel} of ${appliedTotal.toLocaleString()} to ${applied.length} bill(s)`,
      data: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        source: applySource,
        applied_total: appliedTotal,
        available_before: availablePool,
        available_after: Math.max(0, availablePool - appliedTotal),
        applications: applied,
      },
    });
  } catch (error) {
    console.error("applySupplierAdvanceToBills:", error);
    const status = error.status || 500;
    return res.status(status).json({
      success: false,
      error:
        status === 500 ? "Failed to apply supplier deposit" : error.message,
      details:
        process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

/**
 * Money-from-supplier notes debit the advance account. Moving that credit
 * to GIT credits the same advance, so the balance is not left behind.
 * Returns how much of `amount` was cleared from the advance.
 */
async function clearAdvancePostedForCreditNote(
  transaction,
  {
    facilityId,
    creditNoteNumber,
    amount,
    transactionDate,
    description,
    referenceNumber,
    actor,
    supplierName,
    supplierNumber,
  },
) {
  const rows = await db.sequelize.query(
    `SELECT account_code,
            COALESCE(SUM(dr), 0) - COALESCE(SUM(cr), 0) AS net
     FROM general_ledger
     WHERE facility_id = :facilityId
       AND reference_number = :creditNoteNumber
       AND LOWER(type) IN ('accrued', 'advance')
     GROUP BY account_code
     HAVING net > 0.009`,
    {
      replacements: { facilityId, creditNoteNumber },
      type: db.sequelize.QueryTypes.SELECT,
      transaction,
    },
  );

  let left = amount;
  for (const row of rows) {
    if (left <= 0.009) break;
    const take = Math.min(left, parseFloat(row.net) || 0);
    if (take <= 0.009) continue;
    const account = await db.AccountCategory.findOne({
      where: { code: row.account_code, facility_id: facilityId },
      transaction,
    });
    if (!account) continue;
    await GeneralLedger.create(
      {
        transaction_date: transactionDate,
        account_code: account.code,
        account_subhead: account.parent_code || 0,
        dr: 0,
        cr: take,
        account_description: account.description,
        transaction_description: description,
        reference_number: referenceNumber,
        purpose_of_payment: "Move vendor credit to goods in transit",
        payee: supplierName,
        created_by: actor,
        facility_id: facilityId,
        status: "posted",
        type: "accrued",
        transaction_ref: supplierNumber,
      },
      { transaction },
    );
    left -= take;
  }
  return amount - left;
}

/**
 * Reclassify an open vendor credit note into the goods-in-transit pool.
 * Dr Goods in Transit, Cr Accounts Payable, and mark the credit note applied to GIT.
 */
async function moveVendorCreditToGoodsInTransit({
  res,
  facilityId,
  actor,
  supplier,
  supplierNumber,
  moveAmt,
  transactionDate,
  narration,
}) {
  const payableCode = supplier.payable_code;
  if (!payableCode) {
    return res.status(400).json({
      success: false,
      error: "Supplier missing payable_code",
    });
  }
  const payableAccount = await db.AccountCategory.findOne({
    where: { code: payableCode, facility_id: facilityId },
  });
  if (!payableAccount) {
    return res.status(404).json({
      success: false,
      error: `Payable account not found: ${payableCode}`,
    });
  }
  const gitAccount = await resolveGoodsInTransitAccount(facilityId);
  if (!gitAccount) {
    return res.status(404).json({
      success: false,
      error:
        "Goods in Transit account not found in Chart of Accounts. Please add it under Current Assets (e.g. 112103).",
    });
  }

  const openNotes = await getOpenVendorCredits(facilityId, supplierNumber);
  const availableCredit = openNotes.reduce((sum, row) => sum + row.remaining, 0);
  if (moveAmt > availableCredit + 0.01) {
    return res.status(400).json({
      success: false,
      error: `Amount (${moveAmt}) exceeds open vendor credit (${availableCredit})`,
      available_credit_note: availableCredit,
    });
  }

  const referenceNumber = `GIT-${await getAndUpdateNumber("GIT", facilityId)}`;
  const supplierName = supplier.supplier_name || supplierNumber;
  const desc =
    String(narration || "").trim() ||
    `Move vendor credit to goods in transit — ${supplierName}`;

  await db.sequelize.transaction(async (t) => {
    let left = moveAmt;
    for (const note of openNotes) {
      if (left <= 0.009) break;
      const take = Math.min(left, note.remaining);
      if (take <= 0) continue;
      await db.CreditNoteApplication.create(
        {
          facility_id: facilityId,
          credit_note_number: note.creditNoteNumber,
          invoice_ref: "GIT",
          amount: take,
          created_by: actor,
        },
        { transaction: t },
      );
      const clearedAdvance = await clearAdvancePostedForCreditNote(t, {
        facilityId,
        creditNoteNumber: note.creditNoteNumber,
        amount: take,
        transactionDate,
        description: `${desc} — ${note.creditNoteNumber}`,
        referenceNumber,
        actor,
        supplierName,
        supplierNumber,
      });
      const payableAmount = take - clearedAdvance;
      if (payableAmount > 0.009) {
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: payableAccount.code,
            account_subhead: payableAccount.parent_code || 0,
            dr: 0,
            cr: payableAmount,
            account_description: payableAccount.description,
            transaction_description: `${desc} — ${note.creditNoteNumber}`,
            reference_number: referenceNumber,
            purpose_of_payment: "Move vendor credit to goods in transit",
            payee: supplierName,
            created_by: actor,
            facility_id: facilityId,
            status: "posted",
            type: "payable",
            transaction_ref: `${note.creditNoteNumber}-AP`,
          },
          { transaction: t },
        );
      }
      left -= take;
    }

    await GeneralLedger.create(
      {
        transaction_date: transactionDate,
        account_code: gitAccount.code,
        account_subhead: gitAccount.parent_code || 0,
        dr: moveAmt,
        cr: 0,
        account_description: gitAccount.description,
        transaction_description: desc,
        reference_number: referenceNumber,
        purpose_of_payment: "Move vendor credit to goods in transit",
        payee: supplierName,
        created_by: actor,
        facility_id: facilityId,
        status: "posted",
        type: "goods_in_transit",
        transaction_ref: supplierNumber,
      },
      { transaction: t },
    );

    await SupplierEntry.create(
      {
        supplier_number: supplierNumber,
        description: `Vendor credit -> Goods in transit (${formatAmount(moveAmt)})`,
        qty_in: 0,
        qty_out: 0,
        cost: moveAmt,
        facilityId,
        mode_of_payment: "GIT",
        receiptNo: referenceNumber,
        type: "payment",
        link_id: referenceNumber,
        created_by: actor,
        created_at: new Date(),
      },
      { transaction: t },
    );
  });

  const [creditAfter, gitAfter] = await Promise.all([
    getOpenVendorCreditTotal(facilityId, supplierNumber),
    getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
      null,
      gitAccount.code,
    ),
  ]);

  return res.status(201).json({
    success: true,
    message: `Moved ${moveAmt.toLocaleString()} from vendor credit to goods in transit`,
    data: {
      reference_number: referenceNumber,
      supplier_no: supplierNumber,
      amount: moveAmt,
      source: "credit_note",
      available_credit_note: creditAfter,
      available_goods_in_transit: gitAfter,
    },
  });
}

/**
 * POST /api/v1/move-supplier-deposit-to-git
 * Reclassify supplier deposit/advance or an open vendor credit into goods-in-transit.
 * body: { facilityId, userId, supplier_no, amount, transaction_date?, narration?, source?: deposit|credit_note }
 */
exports.moveSupplierDepositToGoodsInTransit = async (req, res) => {
  const {
    facilityId,
    userId,
    supplier_no,
    supplierNo,
    amount,
    narration = "",
  } = req.body;

  const supplierNumber = String(supplier_no || supplierNo || "").trim();
  const actor = userId || pickActor(req);
  const moveAmt = parseAmount(amount) ?? 0;

  if (!facilityId) {
    return res.status(400).json({ success: false, error: "facilityId is required" });
  }
  if (!actor) {
    return res.status(400).json({ success: false, error: "userId is required" });
  }
  if (!supplierNumber) {
    return res.status(400).json({ success: false, error: "supplier_no is required" });
  }
  if (moveAmt <= 0) {
    return res.status(400).json({ success: false, error: "amount must be greater than 0" });
  }

  let normalizedTxDate;
  try {
    normalizedTxDate = validatePostingDate(
      req.body.transaction_date || new Date(),
      { field: "transaction_date" },
    );
  } catch (dateErr) {
    return res.status(400).json({ success: false, error: dateErr.message });
  }
  const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);

  try {
    const supplier = await SuppliersInfo.findOne({
      where: { supplier_number: supplierNumber, facilityId },
    });
    if (!supplier) {
      return res.status(404).json({ success: false, error: "Supplier not found" });
    }

    const moveSource = String(req.body.source || "deposit").toLowerCase();
    if (moveSource === "credit_note" || moveSource === "credit") {
      return moveVendorCreditToGoodsInTransit({
        res,
        facilityId,
        actor,
        supplier,
        supplierNumber,
        moveAmt,
        transactionDate,
        narration,
      });
    }

    const gitAccount = await resolveGoodsInTransitAccount(facilityId);
    if (!gitAccount) {
      return res.status(404).json({
        success: false,
        error:
          "Goods in Transit account not found in Chart of Accounts. Please add it under Current Assets (e.g. 112103).",
      });
    }

    const accruedAvailable = await getAccruedSupplierAdvance(
      facilityId,
      supplierNumber,
    );
    const prepaidAvailable = await getPrepaidSupplierAdvance(
      facilityId,
      supplierNumber,
    );
    const availableDeposit = accruedAvailable + prepaidAvailable;
    if (moveAmt > availableDeposit + 0.01) {
      return res.status(400).json({
        success: false,
        error: `Amount (${moveAmt}) exceeds available deposit (${availableDeposit})`,
        available_deposit: availableDeposit,
      });
    }
    const fromAccrued = Math.min(moveAmt, accruedAvailable);
    const fromPrepaid = Math.round((moveAmt - fromAccrued) * 100) / 100;

    const accrualCode =
      supplier.payable_accural_code || supplier.payable_accrual_code;
    let advanceAccount = null;
    if (fromAccrued > 0.009) {
      if (!accrualCode) {
        return res.status(400).json({
          success: false,
          error: "Supplier missing payable_accural_code (advance account)",
        });
      }
      advanceAccount = await db.AccountCategory.findOne({
        where: { code: accrualCode, facility_id: facilityId },
      });
      if (!advanceAccount) {
        return res.status(404).json({
          success: false,
          error: `Advance account not found: ${accrualCode}`,
        });
      }
    }

    let payableAccount = null;
    if (fromPrepaid > 0.009) {
      const payableCode = supplier.payable_code;
      if (!payableCode) {
        return res.status(400).json({
          success: false,
          error: "Supplier missing payable_code",
        });
      }
      payableAccount = await db.AccountCategory.findOne({
        where: { code: payableCode, facility_id: facilityId },
      });
      if (!payableAccount) {
        return res.status(404).json({
          success: false,
          error: `Payable account not found: ${payableCode}`,
        });
      }
    }

    const referenceNumber = `GIT-${await getAndUpdateNumber("GIT", facilityId)}`;
    const supplierName = supplier.supplier_name || supplierNumber;
    const desc =
      String(narration || "").trim() ||
      `Move deposit to goods in transit — ${supplierName}`;

    await db.sequelize.transaction(async (t) => {
      if (fromAccrued > 0.009 && advanceAccount) {
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: advanceAccount.code,
            account_subhead: advanceAccount.parent_code || 0,
            dr: 0,
            cr: fromAccrued,
            account_description: advanceAccount.description,
            transaction_description: desc,
            reference_number: referenceNumber,
            purpose_of_payment: "Move supplier deposit to goods in transit",
            payee: supplierName,
            created_by: actor,
            facility_id: facilityId,
            status: "posted",
            type: "accrued",
            transaction_ref: supplierNumber,
          },
          { transaction: t },
        );
      }
      if (fromPrepaid > 0.009 && payableAccount) {
        await GeneralLedger.create(
          {
            transaction_date: transactionDate,
            account_code: payableAccount.code,
            account_subhead: payableAccount.parent_code || 0,
            dr: 0,
            cr: fromPrepaid,
            account_description: payableAccount.description,
            transaction_description: desc,
            reference_number: referenceNumber,
            purpose_of_payment: "Move supplier deposit to goods in transit",
            payee: supplierName,
            created_by: actor,
            facility_id: facilityId,
            status: "posted",
            type: "payable",
            transaction_ref: supplierNumber,
          },
          { transaction: t },
        );
      }

      // Increase GIT pool (Dr Goods in Transit CoA)
      await GeneralLedger.create(
        {
          transaction_date: transactionDate,
          account_code: gitAccount.code,
          account_subhead: gitAccount.parent_code || 0,
          dr: moveAmt,
          cr: 0,
          account_description: gitAccount.description,
          transaction_description: desc,
          reference_number: referenceNumber,
          purpose_of_payment: "Move supplier deposit to goods in transit",
          payee: supplierName,
          created_by: actor,
          facility_id: facilityId,
          status: "posted",
          type: "goods_in_transit",
          transaction_ref: supplierNumber,
        },
        { transaction: t },
      );

      await SupplierEntry.create(
        {
          supplier_number: supplierNumber,
          description: `Deposit -> Goods in transit (${formatAmount(moveAmt)})`,
          qty_in: 0,
          qty_out: 0,
          cost: moveAmt,
          facilityId,
          mode_of_payment: "GIT",
          receiptNo: referenceNumber,
          type: "payment",
          link_id: referenceNumber,
          created_by: actor,
          created_at: new Date(),
        },
        { transaction: t },
      );
    });

    const [depositAfter, gitAfter] = await Promise.all([
      getAvailableSupplierAdvance(facilityId, supplierNumber),
      getAvailableSupplierGoodsInTransit(
        facilityId,
        supplierNumber,
        null,
        gitAccount.code,
      ),
    ]);

    await recordActivity({
      facilityId,
      userId: actor,
      action: "move",
      entityType: "supplier_advance",
      entityId: referenceNumber,
      entityLabel: supplierName,
      after: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        amount: moveAmt,
        available_deposit: depositAfter,
        available_goods_in_transit: gitAfter,
      },
      remark: desc,
    });

    try {
      const { notifyWorkflowPosting, WORKFLOW_NEXT } = require("../services/workflowMail");
      void notifyWorkflowPosting({
        facilityId,
        actorUserId: actor,
        documentId: referenceNumber,
        documentType: "Deposit to GIT",
        eventLabel: "posted",
        nextStep: WORKFLOW_NEXT.depositToGit,
        details: [
          ["Reference", referenceNumber],
          ["Supplier", supplierName],
          ["Supplier no", supplierNumber],
          ["Amount", moveAmt],
          ["Deposit remaining", depositAfter],
          ["GIT balance", gitAfter],
        ],
        remark: desc,
        inAppType: "deposit_to_git",
      });
    } catch (notifErr) {
      console.warn("Deposit to GIT mail skipped:", notifErr?.message || notifErr);
    }

    return res.status(201).json({
      success: true,
      message: `Moved ${moveAmt.toLocaleString()} from deposit to goods in transit`,
      data: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        amount: moveAmt,
        available_deposit: depositAfter,
        available_goods_in_transit: gitAfter,
      },
    });
  } catch (error) {
    console.error("moveSupplierDepositToGoodsInTransit:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to move deposit to goods in transit",
      details:
        process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

/**
 * Write off goods-in-transit (lost/damaged/never received).
 * Dr expense (Goods in Transit Loss / Inventory Write-off) | Cr GIT CoA.
 * POST /api/v1/write-off-supplier-git
 */
exports.writeOffSupplierGoodsInTransit = async (req, res) => {
  const {
    facilityId,
    userId,
    supplier_no,
    supplierNo,
    amount,
    narration = "",
    expense_code,
    expenseCode,
    write_off_account,
  } = req.body;

  const supplierNumber = String(supplier_no || supplierNo || "").trim();
  const actor = userId || pickActor(req);
  const writeAmt = parseAmount(amount) ?? 0;
  const preferredExpense =
    expense_code || expenseCode || write_off_account || null;

  if (!facilityId) {
    return res.status(400).json({ success: false, error: "facilityId is required" });
  }
  if (!actor) {
    return res.status(400).json({ success: false, error: "userId is required" });
  }
  if (!supplierNumber) {
    return res.status(400).json({ success: false, error: "supplier_no is required" });
  }
  if (writeAmt <= 0) {
    return res.status(400).json({ success: false, error: "amount must be greater than 0" });
  }

  let normalizedTxDate;
  try {
    normalizedTxDate = validatePostingDate(
      req.body.transaction_date || new Date(),
      { field: "transaction_date" },
    );
  } catch (dateErr) {
    return res.status(400).json({ success: false, error: dateErr.message });
  }
  const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);

  try {
    const supplier = await SuppliersInfo.findOne({
      where: { supplier_number: supplierNumber, facilityId },
    });
    if (!supplier) {
      return res.status(404).json({ success: false, error: "Supplier not found" });
    }

    const gitAccount = await resolveGoodsInTransitAccount(facilityId);
    if (!gitAccount) {
      return res.status(404).json({
        success: false,
        error:
          "Goods in Transit account not found in Chart of Accounts. Please add it under Current Assets.",
      });
    }

    const expenseAccount = await resolveGitWriteOffExpenseAccount(
      facilityId,
      preferredExpense,
    );
    if (!expenseAccount) {
      return res.status(404).json({
        success: false,
        error:
          "Write-off expense account not found. Add Goods in Transit Loss (800904) or Inventory Write-off (800901).",
      });
    }

    const availableGit = await getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
      null,
      gitAccount.code,
    );
    if (writeAmt > availableGit + 0.01) {
      return res.status(400).json({
        success: false,
        error: `Amount (${writeAmt}) exceeds available goods in transit (${availableGit})`,
        available_goods_in_transit: availableGit,
      });
    }

    const referenceNumber = `GWO-${await getAndUpdateNumber("GWO", facilityId)}`;
    const supplierName = supplier.supplier_name || supplierNumber;
    const desc =
      String(narration || "").trim() ||
      `Write-off goods in transit — ${supplierName}`;

    await db.sequelize.transaction(async (t) => {
      // Dr expense / loss
      await GeneralLedger.create(
        {
          transaction_date: transactionDate,
          account_code: expenseAccount.code,
          account_subhead: expenseAccount.parent_code || 0,
          dr: writeAmt,
          cr: 0,
          account_description: expenseAccount.description,
          transaction_description: desc,
          reference_number: referenceNumber,
          purpose_of_payment: "Write-off supplier goods in transit",
          payee: supplierName,
          created_by: actor,
          facility_id: facilityId,
          status: "posted",
          type: "expenses",
          transaction_ref: supplierNumber,
        },
        { transaction: t },
      );

      // Cr GIT CoA (clear asset)
      await GeneralLedger.create(
        {
          transaction_date: transactionDate,
          account_code: gitAccount.code,
          account_subhead: gitAccount.parent_code || 0,
          dr: 0,
          cr: writeAmt,
          account_description: gitAccount.description,
          transaction_description: desc,
          reference_number: referenceNumber,
          purpose_of_payment: "Write-off supplier goods in transit",
          payee: supplierName,
          created_by: actor,
          facility_id: facilityId,
          status: "posted",
          type: "goods_in_transit",
          transaction_ref: supplierNumber,
        },
        { transaction: t },
      );

      await SupplierEntry.create(
        {
          supplier_number: supplierNumber,
          description: `GIT write-off (${formatAmount(writeAmt)}) - ${expenseAccount.description}`,
          qty_in: 0,
          qty_out: 1,
          cost: writeAmt,
          facilityId,
          mode_of_payment: "WRITE_OFF",
          receiptNo: referenceNumber,
          type: "payment",
          link_id: referenceNumber,
          created_by: actor,
          created_at: new Date(),
        },
        { transaction: t },
      );
    });

    const gitAfter = await getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
      null,
      gitAccount.code,
    );

    await recordActivity({
      facilityId,
      userId: actor,
      action: "write_off",
      entityType: "supplier_advance",
      entityId: referenceNumber,
      entityLabel: supplierName,
      after: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        amount: writeAmt,
        expense_code: expenseAccount.code,
        git_account: gitAccount.code,
        available_goods_in_transit: gitAfter,
      },
      remark: desc,
    });

    return res.status(201).json({
      success: true,
      message: `Wrote off ${writeAmt.toLocaleString()} goods in transit`,
      data: {
        reference_number: referenceNumber,
        supplier_no: supplierNumber,
        amount: writeAmt,
        expense_code: expenseAccount.code,
        expense_description: expenseAccount.description,
        git_account: gitAccount.code,
        available_goods_in_transit: gitAfter,
      },
    });
  } catch (error) {
    console.error("writeOffSupplierGoodsInTransit:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to write off goods in transit",
      details:
        process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

function formatAmount(n) {
  return Number(n || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function hasSupplierReverseEntry(facilityId, originalRef, transaction) {
  const rows = await db.sequelize.query(
    `SELECT entry_id FROM supplier_entries
     WHERE facilityId = :facilityId
       AND link_id = :originalRef
       AND UPPER(IFNULL(mode_of_payment, '')) = 'REVERSE'
     LIMIT 1`,
    {
      replacements: { facilityId, originalRef: String(originalRef || "").trim() },
      type: db.sequelize.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
  return Boolean(rows?.[0]);
}

async function loadGlByReference(facilityId, referenceNumber, transaction) {
  return GeneralLedger.findAll({
    where: {
      facility_id: facilityId,
      reference_number: String(referenceNumber || "").trim(),
    },
    order: [["transaction_id", "ASC"]],
    ...(transaction ? { transaction } : {}),
  });
}

async function postCompensatingGlRows({
  rows,
  transaction,
  newReference,
  actor,
  narration,
  transactionDate,
}) {
  let count = 0;
  for (const row of rows || []) {
    const plain = row.get ? row.get({ plain: true }) : row;
    const desc = String(plain.transaction_description || "");
    if (/^VOID:/i.test(desc)) continue;
    if (String(plain.status || "").toLowerCase() === "reversed") continue;
    const dr = parseFloat(plain.dr || 0);
    const cr = parseFloat(plain.cr || 0);
    if (Math.abs(dr) < 0.009 && Math.abs(cr) < 0.009) continue;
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
    clone.reference_number = newReference;
    clone.created_by = actor;
    clone.transaction_date = transactionDate || plain.transaction_date;
    clone.transaction_description = `VOID: ${plain.transaction_description || newReference}`.slice(
      0,
      500,
    );
    clone.purpose_of_payment = String(
      narration || plain.purpose_of_payment || `Reverse ${plain.reference_number}`,
    ).slice(0, 150);
    await GeneralLedger.create(clone, { transaction });
    count += 1;
  }
  return count;
}

/**
 * POST /api/v1/reverse-supplier-git-move
 * body: { facilityId, userId, reference_number, narration? }
 */
exports.reverseSupplierGitMove = async (req, res) => {
  const facilityId = req.body?.facilityId;
  const actor = req.body?.userId || pickActor(req);
  const referenceNumber = String(req.body?.reference_number || "").trim();
  const narration = String(req.body?.narration || "").trim();

  if (!facilityId || !actor || !/^GIT[-_]/i.test(referenceNumber)) {
    return res.status(400).json({
      success: false,
      error: "facilityId, userId, and a GIT- reference_number are required",
    });
  }

  try {
    if (await hasSupplierReverseEntry(facilityId, referenceNumber)) {
      return res.status(400).json({
        success: false,
        error: "This GIT move has already been reversed",
      });
    }

    const entry = await SupplierEntry.findOne({
      where: {
        facilityId,
        receiptNo: referenceNumber,
      },
    });
    if (!entry) {
      return res.status(404).json({
        success: false,
        error: "GIT move not found",
      });
    }

    const supplierNumber = entry.supplier_number;
    const originalAmt = parseFloat(entry.cost) || 0;
    const gitAccount = await resolveGoodsInTransitAccount(facilityId);
    const availableGit = await getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
      null,
      gitAccount?.code,
    );
    const reverseAmt = Math.min(originalAmt, availableGit);
    if (reverseAmt <= 0.009) {
      return res.status(400).json({
        success: false,
        error:
          "No goods in transit left to reverse. Reverse any GIT applications or write-offs first.",
        available_goods_in_transit: availableGit,
      });
    }

    const glRows = await loadGlByReference(facilityId, referenceNumber);
    if (!glRows.length) {
      return res.status(404).json({
        success: false,
        error: "No ledger lines found for this GIT move",
      });
    }

    let normalizedTxDate;
    try {
      normalizedTxDate = validatePostingDate(new Date(), {
        field: "transaction_date",
      });
    } catch (dateErr) {
      return res.status(400).json({ success: false, error: dateErr.message });
    }
    const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);
    const reverseRef = `RGIT-${await getAndUpdateNumber("RGIT", facilityId)}`;
    const desc =
      narration ||
      `Reverse GIT move ${referenceNumber} — ${supplierNumber}`;

    await db.sequelize.transaction(async (t) => {
      await postCompensatingGlRows({
        rows: glRows,
        transaction: t,
        newReference: reverseRef,
        actor,
        narration: desc,
        transactionDate,
      });

      const cnRefs = [
        ...new Set(
          glRows
            .map((r) => String(r.transaction_ref || ""))
            .filter((ref) => /^CN-S-/i.test(ref))
            .map((ref) => ref.replace(/-AP$/i, "")),
        ),
      ];
      let left = reverseAmt;
      for (const cn of cnRefs) {
        if (left <= 0.009) break;
        const apps = await db.CreditNoteApplication.findAll({
          where: {
            facility_id: facilityId,
            credit_note_number: cn,
            invoice_ref: "GIT",
          },
          order: [["created_at", "DESC"]],
          transaction: t,
        });
        for (const app of apps) {
          if (left <= 0.009) break;
          const amt = parseFloat(app.amount) || 0;
          if (amt <= left + 0.009) {
            left -= amt;
            await app.destroy({ transaction: t });
          }
        }
      }

      await SupplierEntry.create(
        {
          supplier_number: supplierNumber,
          description: desc.slice(0, 255),
          qty_in: 0,
          qty_out: 0,
          cost: reverseAmt,
          facilityId,
          mode_of_payment: "REVERSE",
          receiptNo: reverseRef,
          type: "payment",
          link_id: referenceNumber,
          created_by: actor,
          created_at: new Date(),
        },
        { transaction: t },
      );
    });

    const gitAfter = await getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
      null,
      gitAccount?.code,
    );

    await recordActivity({
      facilityId,
      userId: actor,
      action: "reverse",
      entityType: "supplier_advance",
      entityId: reverseRef,
      entityLabel: supplierNumber,
      after: {
        original_reference: referenceNumber,
        reverse_reference: reverseRef,
        amount: reverseAmt,
        available_goods_in_transit: gitAfter,
      },
      remark: desc,
    });

    return res.json({
      success: true,
      message: `Reversed GIT move ${referenceNumber}`,
      data: {
        reference_number: reverseRef,
        original_reference: referenceNumber,
        amount: reverseAmt,
        available_goods_in_transit: gitAfter,
      },
    });
  } catch (error) {
    console.error("reverseSupplierGitMove:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to reverse GIT move",
    });
  }
};

/**
 * POST /api/v1/reverse-supplier-advance-application
 * body: { facilityId, userId, reference_number (SAD-*), invoice_refs?[] }
 */
exports.reverseSupplierAdvanceApplication = async (req, res) => {
  const facilityId = req.body?.facilityId;
  const actor = req.body?.userId || pickActor(req);
  const referenceNumber = String(req.body?.reference_number || "").trim();
  const invoiceFilter = Array.isArray(req.body?.invoice_refs)
    ? req.body.invoice_refs.map((x) => String(x || "").trim()).filter(Boolean)
    : null;
  const narration = String(req.body?.narration || "").trim();

  if (!facilityId || !actor || !/^SAD[-_]/i.test(referenceNumber)) {
    return res.status(400).json({
      success: false,
      error: "facilityId, userId, and a SAD- reference_number are required",
    });
  }

  try {
    if (await hasSupplierReverseEntry(facilityId, referenceNumber)) {
      return res.status(400).json({
        success: false,
        error: "This application has already been reversed",
      });
    }

    const entries = await SupplierEntry.findAll({
      where: { facilityId, receiptNo: referenceNumber },
    });
    if (!entries.length) {
      return res.status(404).json({
        success: false,
        error: "Application batch not found",
      });
    }

    const supplierNumber = entries[0].supplier_number;
    const selected = invoiceFilter?.length
      ? entries.filter((e) => invoiceFilter.includes(String(e.link_id || e.cheque_no || "")))
      : entries;
    if (!selected.length) {
      return res.status(400).json({
        success: false,
        error: "No matching bill applications to reverse",
      });
    }

    let normalizedTxDate;
    try {
      normalizedTxDate = validatePostingDate(new Date(), {
        field: "transaction_date",
      });
    } catch (dateErr) {
      return res.status(400).json({ success: false, error: dateErr.message });
    }
    const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);
    const reverseRef = `RSAD-${await getAndUpdateNumber("RSAD", facilityId)}`;
    const desc =
      narration || `Reverse apply ${referenceNumber} — ${supplierNumber}`;

    let reversedTotal = 0;
    await db.sequelize.transaction(async (t) => {
      for (const entry of selected) {
        const billRef = String(entry.link_id || entry.cheque_no || "").trim();
        const amt = parseFloat(entry.cost) || 0;
        if (!billRef || amt <= 0.009) continue;
        const glRows = await loadGlByReference(facilityId, billRef, t);
        const related = glRows.filter((row) => {
          const plain = row.get ? row.get({ plain: true }) : row;
          const d = String(plain.transaction_description || "");
          return (
            d.includes(referenceNumber) ||
            d.includes(billRef) ||
            String(plain.purpose_of_payment || "").includes(billRef)
          );
        });
        const toFlip =
          related.length > 0
            ? related.filter((row) => {
                const plain = row.get ? row.get({ plain: true }) : row;
                const lineAmt =
                  parseFloat(plain.dr || 0) || parseFloat(plain.cr || 0);
                return Math.abs(lineAmt - amt) < 0.05;
              })
            : [];
        const rowsForBill =
          toFlip.length >= 2
            ? toFlip
            : glRows.filter((row) => {
                const plain = row.get ? row.get({ plain: true }) : row;
                const lineAmt =
                  parseFloat(plain.dr || 0) || parseFloat(plain.cr || 0);
                const type = String(plain.type || "").toLowerCase();
                return (
                  Math.abs(lineAmt - amt) < 0.05 &&
                  (type === "payment" ||
                    type === "goods_in_transit" ||
                    type === "git" ||
                    type === "accrued")
                );
              });
        if (rowsForBill.length) {
          await postCompensatingGlRows({
            rows: rowsForBill,
            transaction: t,
            newReference: reverseRef,
            actor,
            narration: `${desc} — ${billRef}`,
            transactionDate,
          });
        }
        reversedTotal += amt;
      }

      await SupplierEntry.create(
        {
          supplier_number: supplierNumber,
          description: desc.slice(0, 255),
          qty_in: 0,
          qty_out: 0,
          cost: reversedTotal,
          facilityId,
          mode_of_payment: "REVERSE",
          receiptNo: reverseRef,
          type: "payment",
          link_id: referenceNumber,
          created_by: actor,
          created_at: new Date(),
        },
        { transaction: t },
      );
    });

    await recordActivity({
      facilityId,
      userId: actor,
      action: "reverse",
      entityType: "supplier_advance",
      entityId: reverseRef,
      entityLabel: supplierNumber,
      after: {
        original_reference: referenceNumber,
        reverse_reference: reverseRef,
        amount: reversedTotal,
      },
      remark: desc,
    });

    return res.json({
      success: true,
      message: `Reversed application ${referenceNumber}`,
      data: {
        reference_number: reverseRef,
        original_reference: referenceNumber,
        amount: reversedTotal,
      },
    });
  } catch (error) {
    console.error("reverseSupplierAdvanceApplication:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to reverse application",
    });
  }
};

/**
 * POST /api/v1/reverse-supplier-git-write-off
 * body: { facilityId, userId, reference_number (GWO-*), narration? }
 */
exports.reverseSupplierGitWriteOff = async (req, res) => {
  const facilityId = req.body?.facilityId;
  const actor = req.body?.userId || pickActor(req);
  const referenceNumber = String(req.body?.reference_number || "").trim();
  const narration = String(req.body?.narration || "").trim();

  if (!facilityId || !actor || !/^GWO[-_]/i.test(referenceNumber)) {
    return res.status(400).json({
      success: false,
      error: "facilityId, userId, and a GWO- reference_number are required",
    });
  }

  try {
    if (await hasSupplierReverseEntry(facilityId, referenceNumber)) {
      return res.status(400).json({
        success: false,
        error: "This write-off has already been reversed",
      });
    }

    const entry = await SupplierEntry.findOne({
      where: { facilityId, receiptNo: referenceNumber },
    });
    if (!entry) {
      return res.status(404).json({
        success: false,
        error: "GIT write-off not found",
      });
    }

    const glRows = await loadGlByReference(facilityId, referenceNumber);
    if (!glRows.length) {
      return res.status(404).json({
        success: false,
        error: "No ledger lines found for this write-off",
      });
    }

    let normalizedTxDate;
    try {
      normalizedTxDate = validatePostingDate(new Date(), {
        field: "transaction_date",
      });
    } catch (dateErr) {
      return res.status(400).json({ success: false, error: dateErr.message });
    }
    const transactionDate = new Date(`${normalizedTxDate}T12:00:00`);
    const reverseRef = `RGWO-${await getAndUpdateNumber("RGWO", facilityId)}`;
    const supplierNumber = entry.supplier_number;
    const amt = parseFloat(entry.cost) || 0;
    const desc =
      narration ||
      `Reverse GIT write-off ${referenceNumber} — ${supplierNumber}`;

    await db.sequelize.transaction(async (t) => {
      await postCompensatingGlRows({
        rows: glRows,
        transaction: t,
        newReference: reverseRef,
        actor,
        narration: desc,
        transactionDate,
      });
      await SupplierEntry.create(
        {
          supplier_number: supplierNumber,
          description: desc.slice(0, 255),
          qty_in: 0,
          qty_out: 0,
          cost: amt,
          facilityId,
          mode_of_payment: "REVERSE",
          receiptNo: reverseRef,
          type: "payment",
          link_id: referenceNumber,
          created_by: actor,
          created_at: new Date(),
        },
        { transaction: t },
      );
    });

    const gitAfter = await getAvailableSupplierGoodsInTransit(
      facilityId,
      supplierNumber,
    );

    await recordActivity({
      facilityId,
      userId: actor,
      action: "reverse",
      entityType: "supplier_advance",
      entityId: reverseRef,
      entityLabel: supplierNumber,
      after: {
        original_reference: referenceNumber,
        reverse_reference: reverseRef,
        amount: amt,
        available_goods_in_transit: gitAfter,
      },
      remark: desc,
    });

    return res.json({
      success: true,
      message: `Reversed write-off ${referenceNumber}`,
      data: {
        reference_number: reverseRef,
        original_reference: referenceNumber,
        amount: amt,
        available_goods_in_transit: gitAfter,
      },
    });
  } catch (error) {
    console.error("reverseSupplierGitWriteOff:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to reverse write-off",
    });
  }
};

/**
 * Enrich history with reversible flags (second pass).
 * GET same payload as history; call after mapping or from UI via this helper endpoint.
 */
exports.markSupplierHistoryReversible = async (facilityId, results) => {
  const refs = (results || [])
    .map((r) => String(r.receipt_no || "").trim())
    .filter((r) => /^GIT[-_]/i.test(r) || /^SAD[-_]/i.test(r) || /^GWO[-_]/i.test(r));
  if (!refs.length) {
    return (results || []).map((r) => ({ ...r, reversible: false }));
  }
  const reversed = await db.sequelize.query(
    `SELECT link_id FROM supplier_entries
     WHERE facilityId = :facilityId
       AND UPPER(IFNULL(mode_of_payment, '')) = 'REVERSE'
       AND link_id IN (:refs)`,
    {
      replacements: { facilityId, refs },
      type: db.sequelize.QueryTypes.SELECT,
    },
  );
  const reversedSet = new Set(
    (reversed || []).map((r) => String(r.link_id || "").trim()),
  );
  return (results || []).map((r) => {
    const receipt = String(r.receipt_no || "").trim();
    const op = r.operation;
    const canType =
      op === "git_move" || op === "advance_apply" || op === "git_write_off";
    return {
      ...r,
      reversible: Boolean(canType && receipt && !reversedSet.has(receipt)),
    };
  });
};
