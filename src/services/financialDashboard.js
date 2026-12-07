const moment = require("moment");
const { QueryTypes } = require("sequelize");
const { sqlEq, sqlCol } = require("../utils/sqlCollate");
const {
  SALES_INVOICE_GL_SETTLEMENT_SUBQUERY,
  SALES_INVOICE_AMOUNT_DUE_SQL,
} = require("./salesInvoiceSettlement");
const {
  parseAgingPeriods,
  parseAgingConfig,
  emptyAgingMap,
  buildAgingSelectSql,
  mapAgingRow,
  DEFAULT_AGING_PERIODS,
} = require("../utils/agingPeriods");

const EXPENSE_COLORS = [
  "#CC4D3D",
  "#F2A93B",
  "#2563eb",
  "#7c3aed",
  "#10b981",
  "#d97706",
  "#e11d48",
  "#0d9488",
];

function convertQueryDate(dateStr) {
  if (!dateStr) return null;
  const parts = String(dateStr).split("-");
  if (parts.length === 3 && parts[0].length === 2) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return dateStr;
}

function getDefaultPeriod() {
  const toDate = moment().format("YYYY-MM-DD");
  const fromDate = moment().subtract(30, "days").format("YYYY-MM-DD");
  return { fromDate, toDate };
}

function getPriorPeriod(fromDate, toDate) {
  const from = moment(fromDate, "YYYY-MM-DD");
  const to = moment(toDate, "YYYY-MM-DD");
  const days = to.diff(from, "days") + 1;
  const priorTo = from.clone().subtract(1, "day");
  const priorFrom = priorTo.clone().subtract(days - 1, "days");
  return {
    fromDate: priorFrom.format("YYYY-MM-DD"),
    toDate: priorTo.format("YYYY-MM-DD"),
  };
}

function pctChange(current, previous) {
  const cur = parseFloat(current || 0);
  const prev = parseFloat(previous || 0);
  // No prior activity → not a real % change (avoid fake +100%)
  if (prev === 0) {
    return { value: null, label: "— vs prior period" };
  }
  const value = ((cur - prev) / Math.abs(prev)) * 100;
  return {
    value,
    label: `${value > 0 ? "+" : ""}${value.toFixed(1)}%`,
  };
}

function formatExpenseLabel(name) {
  if (!name) return "Other";
  return String(name)
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Normalize CoA type: "Operating Expenses" / "operating_expenses" → operating_expenses */
function normalizeTypeSql(column) {
  return `LOWER(REPLACE(REPLACE(REPLACE(IFNULL(${column}, ''), '-', '_'), ' ', '_'), '__', '_'))`;
}

/** Match account_category.type for operating expenses. */
function isOperatingExpensesTypeSql(column = "ac.type") {
  return `${normalizeTypeSql(column)} = 'operating_expenses'`;
}

/**
 * Dashboard summary. Every income account counts as Revenue (turnover plus other
 * income), so the cards read:
 *   Revenue − COGS = Gross Profit
 *   Gross Profit − Operating Expenses = Net Profit
 * Net Profit is the same figure as profit after tax on the Income Statement.
 */
function roundMoney(value) {
  return Math.round((parseFloat(value || 0) + Number.EPSILON) * 100) / 100;
}

function computePlFigures(row) {
  const revenue = roundMoney(
    parseFloat(row.turnover || 0) + parseFloat(row.other_income || 0),
  );
  const cogs = roundMoney(row.cogs);
  const operatingExpenses = roundMoney(row.opex);
  const grossProfit = roundMoney(revenue - cogs);
  const netProfit = roundMoney(grossProfit - operatingExpenses);
  return {
    revenue,
    cogs,
    grossProfit,
    operatingExpenses,
    netProfit,
    expenses: roundMoney(cogs + operatingExpenses),
  };
}

const KNOWN_PL_LINE_SET = new Set([
  "turnover",
  "other_income",
  "cost_of_sales",
  "admin_costs",
  "finance",
  "interest",
  "tax",
  "taxes",
  "impairment",
]);

function normalizePlKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/ /g, "_")
    .replace(/__/g, "_");
}

function isTurnoverAccount(cls) {
  if (String(cls.class_nature || "").toUpperCase() !== "REVENUE") return false;
  const pl = normalizePlKey(cls.class_pl_line);
  const type = normalizePlKey(cls.class_type);
  if (pl === "turnover") return true;
  return (
    !KNOWN_PL_LINE_SET.has(pl) &&
    type.includes("operating") &&
    !type.includes("non_operating")
  );
}

function isOtherIncomeAccount(cls) {
  if (String(cls.class_nature || "").toUpperCase() !== "REVENUE") return false;
  if (isTurnoverAccount(cls)) return false;
  const pl = normalizePlKey(cls.class_pl_line);
  return pl === "other_income" || !KNOWN_PL_LINE_SET.has(pl);
}

function isCogsAccount(cls) {
  if (String(cls.class_nature || "").toUpperCase() !== "EXPENSE") return false;
  const pl = normalizePlKey(cls.class_pl_line);
  const type = normalizePlKey(cls.class_type);
  return pl === "cost_of_sales" || (!KNOWN_PL_LINE_SET.has(pl) && type === "cost_of_sales");
}

async function fetchCoaClassMap(sequelize, facilityId) {
  const rows = await sequelize.query(
    `
      SELECT
        leaf.code AS code,
        leaf.display AS display,
        leaf.is_active AS is_active,
        leaf.account_nature AS account_nature,
        CASE WHEN grp.code IS NOT NULL THEN grp.pl_line ELSE leaf.pl_line END AS class_pl_line,
        CASE WHEN grp.code IS NOT NULL THEN grp.type ELSE leaf.type END AS class_type,
        CASE WHEN grp.code IS NOT NULL THEN grp.account_nature ELSE leaf.account_nature END AS class_nature
      FROM account_category leaf
      LEFT JOIN account_category grp
        ON grp.code = leaf.parent_code
        AND grp.facility_id = leaf.facility_id
        AND grp.display = 0
        AND grp.parent_code != '0'
        AND grp.is_active = 1
        AND grp.account_nature IN ('REVENUE', 'EXPENSE')
      WHERE leaf.facility_id = :facilityId
    `,
    { replacements: { facilityId }, type: QueryTypes.SELECT },
  );
  const map = new Map();
  for (const row of rows) {
    map.set(String(row.code), row);
  }
  return map;
}

async function fetchGlPlAggregates(
  sequelize,
  facilityId,
  fromDate,
  toDate,
  groupMonth = false,
) {
  const monthSelect = groupMonth
    ? "DATE_FORMAT(gl.transaction_date, '%Y-%m') AS month_key,"
    : "";
  const monthGroup = groupMonth ? "month_key, " : "";
  return sequelize.query(
    `
      SELECT
        ${monthSelect}
        gl.account_code,
        gl.type,
        CASE WHEN gl.transaction_description LIKE 'COGS [%' THEN 1 ELSE 0 END AS is_cogs_desc,
        COALESCE(SUM(gl.dr), 0) AS dr,
        COALESCE(SUM(gl.cr), 0) AS cr
      FROM general_ledger gl
      WHERE gl.facility_id = :facilityId
        AND gl.transaction_date BETWEEN :fromDate AND :toDate
        AND gl.type NOT IN (
          'opening_balance',
          'bank',
          'payment',
          'payable',
          'receivable',
          'recevable',
          'deposit',
          'accrued',
          'inventory',
          'goods_in_transit',
          'git'
        )
      GROUP BY ${monthGroup}gl.account_code, gl.type, is_cogs_desc
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );
}

function classifyGlAggregates(rows, coaMap) {
  const totals = { turnover: 0, other_income: 0, cogs: 0, opex: 0 };
  for (const row of rows) {
    const ac = coaMap.get(String(row.account_code || "")) || {};
    const type = String(row.type || "").toLowerCase();
    const isCogsJournal = type === "expenses" && Number(row.is_cogs_desc) === 1;
    const isStock = type === "inventory";
    const isSalesJournal = type === "revenue";
    const nature = String(ac.account_nature || "").toUpperCase();
    const classNature = String(ac.class_nature || "").toUpperCase();
    const reported =
      Number(ac.display) === 1 &&
      Number(ac.is_active) === 1 &&
      (nature === "REVENUE" || nature === "EXPENSE");
    const keep = !(isStock || (isCogsJournal && nature === "REVENUE"));
    const dr = parseFloat(row.dr || 0);
    const cr = parseFloat(row.cr || 0);
    const cls = {
      class_nature: ac.class_nature,
      class_pl_line: ac.class_pl_line,
      class_type: ac.class_type,
    };

    if (reported && isTurnoverAccount(cls) && keep) totals.turnover += cr - dr;
    if (reported && isOtherIncomeAccount(cls) && keep) {
      totals.other_income += cr - dr;
    }
    if (reported && isCogsAccount(cls) && keep) totals.cogs += dr - cr;
    if (reported && classNature === "EXPENSE" && !isCogsAccount(cls) && keep) {
      totals.opex += dr - cr;
    }
    if (isSalesJournal && nature !== "REVENUE") totals.turnover += cr - dr;
    if (isCogsJournal && nature !== "EXPENSE") totals.cogs += dr - cr;
  }
  return totals;
}

function periodTotalsFromPl(pl) {
  return {
    totalRevenue: pl.revenue,
    totalIncome: pl.revenue,
    totalExpenses: pl.expenses,
    cogs: pl.cogs,
    grossProfit: pl.grossProfit,
    operatingExpenses: pl.operatingExpenses,
    netProfit: pl.netProfit,
  };
}

async function fetchPeriodTotals(sequelize, facilityId, fromDate, toDate, coaMap) {
  const map = coaMap || (await fetchCoaClassMap(sequelize, facilityId));
  const rows = await fetchGlPlAggregates(
    sequelize,
    facilityId,
    fromDate,
    toDate,
    false,
  );
  return periodTotalsFromPl(computePlFigures(classifyGlAggregates(rows, map)));
}

async function fetchCashInBank(sequelize, facilityId, asOfDate, priorAsOfDate) {
  // Resolve cash/bank heads from CoA (tiny), then hit GL with indexable
  // type / account_code predicates instead of a function-wrapped CoA join.
  const codeRows = await sequelize.query(
    `
      SELECT code
      FROM account_category
      WHERE facility_id = :facilityId
        AND UPPER(account_nature) = 'ASSET'
        AND (
          ${normalizeTypeSql("type")} IN (
            'cash_and_cash_equivalents',
            'current_assets'
          )
          OR LOWER(IFNULL(subcategory, '')) IN (
            'bank',
            'cash',
            'cash_and_cash_equivalents'
          )
        )
    `,
    { replacements: { facilityId }, type: QueryTypes.SELECT },
  );
  const accountCodes = [
    ...new Set(codeRows.map((row) => row.code).filter(Boolean)),
  ];

  const cashAccountUnion = accountCodes.length
    ? `
        UNION ALL
        SELECT transaction_date, dr - cr AS amount
        FROM general_ledger
        WHERE facility_id = :facilityId
          AND transaction_date <= :asOfDate
          AND type != 'opening_balance'
          AND type != 'bank'
          AND account_code IN (:accountCodes)
      `
    : "";

  const rows = await sequelize.query(
    `
      SELECT
        COALESCE(SUM(CASE
          WHEN transaction_date <= :asOfDate THEN amount ELSE 0
        END), 0) AS cash_balance,
        COALESCE(SUM(CASE
          WHEN transaction_date <= :priorAsOfDate THEN amount ELSE 0
        END), 0) AS prior_cash_balance
      FROM (
        SELECT transaction_date, dr - cr AS amount
        FROM general_ledger
        WHERE facility_id = :facilityId
          AND type = 'bank'
          AND transaction_date <= :asOfDate
        ${cashAccountUnion}
      ) cash_lines
    `,
    {
      replacements: {
        facilityId,
        asOfDate,
        priorAsOfDate,
        ...(accountCodes.length ? { accountCodes } : {}),
      },
      type: QueryTypes.SELECT,
    },
  );

  return {
    cashInBank: parseFloat(rows[0]?.cash_balance || 0),
    priorCashInBank: parseFloat(rows[0]?.prior_cash_balance || 0),
  };
}

function monthTrendBounds(fromDate, toDate) {
  const from = moment(fromDate, "YYYY-MM-DD");
  const to = moment(toDate, "YYYY-MM-DD");
  const start = from.isSame(to, "year")
    ? from.clone().startOf("year")
    : from.clone().startOf("month");
  const end = to.clone().startOf("month");
  return { start, end };
}

function emptyTrendPoint(date, label) {
  return {
    date,
    label,
    revenue: 0,
    income: 0,
    expenses: 0,
    cogs: 0,
    grossProfit: 0,
    operatingExpenses: 0,
    netProfit: 0,
  };
}

function buildMonthSeries(fromDate, toDate) {
  const { start, end } = monthTrendBounds(fromDate, toDate);
  const spansYears = !start.isSame(end, "year");
  const months = [];
  const cursor = start.clone();
  while (cursor.isSameOrBefore(end, "month")) {
    months.push(
      emptyTrendPoint(
        cursor.format("YYYY-MM"),
        cursor.format(spansYears ? "MMM YY" : "MMM"),
      ),
    );
    cursor.add(1, "month");
  }
  return months;
}

async function fetchProfitLossTrend(
  sequelize,
  facilityId,
  fromDate,
  toDate,
  coaMap,
) {
  const { start, end } = monthTrendBounds(fromDate, toDate);
  const trendFrom = start.format("YYYY-MM-DD");
  const trendTo = end.clone().endOf("month").format("YYYY-MM-DD");
  const map = coaMap || (await fetchCoaClassMap(sequelize, facilityId));
  const rows = await fetchGlPlAggregates(
    sequelize,
    facilityId,
    trendFrom,
    trendTo,
    true,
  );

  const spansYears = !start.isSame(end, "year");
  const rowsByMonth = new Map();
  for (const row of rows) {
    const key = row.month_key;
    if (!rowsByMonth.has(key)) rowsByMonth.set(key, []);
    rowsByMonth.get(key).push(row);
  }
  const byMonth = new Map(
    [...rowsByMonth.entries()].map(([monthKey, monthRows]) => {
      const pl = computePlFigures(classifyGlAggregates(monthRows, map));
      const month = moment(monthKey, "YYYY-MM");
      return [
        monthKey,
        {
          date: monthKey,
          label: month.format(spansYears ? "MMM YY" : "MMM"),
          revenue: pl.revenue,
          income: pl.revenue,
          expenses: pl.expenses,
          cogs: pl.cogs,
          grossProfit: pl.grossProfit,
          operatingExpenses: pl.operatingExpenses,
          netProfit: pl.netProfit,
        },
      ];
    }),
  );

  return buildMonthSeries(fromDate, toDate).map(
    (slot) => byMonth.get(slot.date) || slot,
  );
}

/**
 * Expense Breakdown — Operating expenses.
 * Category: account_nature = EXPENSE
 * Sub-filter: type = operating_expenses / "Operating Expenses"
 */
async function fetchOperatingExpenseBreakdown(
  sequelize,
  facilityId,
  fromDate,
  toDate,
) {
  const rows = await sequelize.query(
    `
      SELECT
        COALESCE(
          NULLIF(ac.subcategory, ''),
          ac.description,
          'Other Operating Expenses'
        ) AS name,
        ac.subcategory,
        ac.type AS coa_type,
        ac.account_nature,
        COALESCE(SUM(gl.dr - gl.cr), 0) AS amount
      FROM account_category ac
      LEFT JOIN general_ledger gl
        ON ${sqlEq("gl.account_code", "ac.code")}
        AND ${sqlEq("gl.facility_id", "ac.facility_id")}
        AND gl.transaction_date BETWEEN :fromDate AND :toDate
        AND IFNULL(gl.type, '') != 'opening_balance'
      WHERE ac.facility_id = :facilityId
        AND IFNULL(ac.is_active, 1) = 1
        AND UPPER(ac.account_nature) = 'EXPENSE'
        AND ${isOperatingExpensesTypeSql("ac.type")}
      GROUP BY name, ac.subcategory, ac.type, ac.account_nature
      HAVING amount > 0.001
      ORDER BY amount DESC
      LIMIT 10
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );

  // If no operating_expenses activity, show all EXPENSE nature by type/description
  if (rows.length === 0) {
    const allExpenses = await sequelize.query(
      `
        SELECT
          COALESCE(
            NULLIF(ac.type, ''),
            ac.description,
            'Other Expenses'
          ) AS name,
          ac.subcategory,
          ac.type AS coa_type,
          ac.account_nature,
          COALESCE(SUM(gl.dr - gl.cr), 0) AS amount
        FROM general_ledger gl
        INNER JOIN account_category ac
          ON ${sqlEq("ac.code", "gl.account_code")}
          AND ${sqlEq("ac.facility_id", "gl.facility_id")}
        WHERE gl.facility_id = :facilityId
          AND gl.transaction_date BETWEEN :fromDate AND :toDate
          AND IFNULL(gl.type, '') != 'opening_balance'
          AND UPPER(ac.account_nature) = 'EXPENSE'
          AND IFNULL(ac.is_active, 1) = 1
        GROUP BY name, ac.subcategory, ac.type, ac.account_nature
        HAVING amount > 0.001
        ORDER BY amount DESC
        LIMIT 10
      `,
      {
        replacements: { facilityId, fromDate, toDate },
        type: QueryTypes.SELECT,
      },
    );

    return {
      source: "expense_nature",
      items: allExpenses.map((row, index) => ({
        name: formatExpenseLabel(row.name),
        subcategory: row.subcategory,
        type: row.coa_type,
        accountNature: row.account_nature || "EXPENSE",
        amount: parseFloat(row.amount || 0),
        color: EXPENSE_COLORS[index % EXPENSE_COLORS.length],
      })),
    };
  }

  return {
    source: "operating_expenses",
    items: rows.map((row, index) => ({
      name: formatExpenseLabel(row.name),
      subcategory: row.subcategory,
      type: row.coa_type,
      accountNature: row.account_nature,
      amount: parseFloat(row.amount || 0),
      color: EXPENSE_COLORS[index % EXPENSE_COLORS.length],
    })),
  };
}

/**
 * A sales invoice is "paid" once its A/R settles via GL (receivable/bank/deposit
 * legs matched by reference_number) — same rule used by salesInvoiceSettlement.js
 * so the feed's paid/sent split stays consistent with the Invoices widget.
 */
function resolveSalesInvoiceStatus(
  amount,
  arOutstanding,
  cashSettled,
  hasReceivableActivity,
) {
  let amountDue;
  if (arOutstanding >= 0.05) {
    amountDue = Math.min(arOutstanding, amount);
  } else if (hasReceivableActivity) {
    amountDue = 0;
  } else {
    amountDue = Math.max(amount - Math.min(cashSettled, amount), 0);
  }
  const totalPaid = Math.max(amount - amountDue, 0);
  if (amountDue < 0.05) return "paid";
  if (totalPaid >= 0.05) return "partially_paid";
  return "unpaid";
}

async function fetchRecentActivity(sequelize, facilityId, limit = 5) {
  const rows = await sequelize.query(
    `
      WITH recent AS (
        SELECT
          invoice_id, invoice_ref, ref_number, type, amount, description,
          transaction_date, due_date, created_at, customerNo, facility_id
        FROM invoices
        WHERE facility_id = :facilityId
        ORDER BY transaction_date DESC, invoice_id DESC
        LIMIT :limit
      )
      SELECT
        i.invoice_id,
        i.invoice_ref,
        i.ref_number,
        i.type,
        i.amount,
        i.description,
        i.transaction_date,
        i.due_date,
        i.created_at,
        i.customerNo,
        c.fullname AS customer_name,
        c.store_name AS customer_store,
        sup.supplier_name AS supplier_name,
        COALESCE(se_tot.ar_outstanding, 0) AS ar_outstanding,
        COALESCE(se_tot.cash_settled, 0) AS cash_settled,
        COALESCE(se_tot.has_receivable_activity, 0) AS has_receivable_activity
      FROM recent i
      LEFT JOIN customers c
        ON ${sqlEq("c.customerNo", "i.customerNo")} AND ${sqlEq("c.facilityId", "i.facility_id")}
      LEFT JOIN suppliersinfo sup
        ON ${sqlEq("sup.supplier_number", "i.ref_number")} AND ${sqlEq("sup.facilityId", "i.facility_id")}
      LEFT JOIN (
        SELECT
          gl.reference_number AS invoice_ref,
          gl.facility_id,
          CASE
            WHEN ABS(SUM(CASE WHEN gl.type = 'receivable' THEN gl.dr - gl.cr ELSE 0 END)) < 0.05 THEN 0
            ELSE GREATEST(SUM(CASE WHEN gl.type = 'receivable' THEN gl.dr - gl.cr ELSE 0 END), 0)
          END AS ar_outstanding,
          GREATEST(SUM(CASE WHEN gl.type IN ('bank', 'deposit') THEN gl.dr - gl.cr ELSE 0 END), 0) AS cash_settled,
          CASE WHEN SUM(CASE WHEN gl.type = 'receivable' THEN 1 ELSE 0 END) > 0 THEN 1 ELSE 0 END AS has_receivable_activity
        FROM general_ledger gl
        INNER JOIN recent ON recent.invoice_ref = gl.reference_number
        WHERE gl.facility_id = :facilityId
          AND gl.type IN ('receivable', 'bank', 'deposit')
        GROUP BY gl.reference_number, gl.facility_id
      ) se_tot ON ${sqlEq("se_tot.invoice_ref", "i.invoice_ref")} AND ${sqlEq("se_tot.facility_id", "i.facility_id")}
    `,
    {
      replacements: { facilityId, limit },
      type: QueryTypes.SELECT,
    },
  );

  return rows.map((row) => {
    const amount = parseFloat(row.amount || 0);
    const type = String(row.type || "").toLowerCase();
    const ref = row.invoice_ref || row.ref_number || "";

    if (type === "sales") {
      const status = resolveSalesInvoiceStatus(
        amount,
        parseFloat(row.ar_outstanding || 0),
        parseFloat(row.cash_settled || 0),
        Number(row.has_receivable_activity) === 1,
      );
      const isPaid = status === "paid";
      const customerName =
        row.customer_name || row.customer_store || row.customerNo || "customer";
      return {
        id: row.invoice_id,
        date: row.transaction_date || row.created_at,
        description: isPaid
          ? `Invoice ${ref} paid by ${customerName}`
          : `Invoice ${ref} sent to ${customerName}`,
        amount,
        type,
        status,
        // "inflow" = cash actually received; "neutral" = invoice issued, still outstanding
        category: isPaid ? "inflow" : "neutral",
        isInflow: isPaid,
        invoiceRef: row.invoice_ref,
      };
    }

    if (type === "purchase") {
      const supplierName = row.supplier_name || row.ref_number || "supplier";
      return {
        id: row.invoice_id,
        date: row.transaction_date || row.created_at,
        description: `Bill from ${supplierName}`,
        amount: -Math.abs(amount),
        type,
        category: "outflow",
        isInflow: false,
        invoiceRef: row.invoice_ref,
      };
    }

    if (type === "payroll") {
      return {
        id: row.invoice_id,
        date: row.transaction_date || row.created_at,
        description: "Payroll run processed",
        amount: -Math.abs(amount),
        type,
        category: "outflow",
        isInflow: false,
        invoiceRef: row.invoice_ref,
      };
    }

    const detail = row.description || row.customerNo || "";
    return {
      id: row.invoice_id,
      date: row.transaction_date || row.created_at,
      description: ["Invoice", ref, detail].filter(Boolean).join(" · "),
      amount: -Math.abs(amount),
      type,
      category: "outflow",
      isInflow: false,
      invoiceRef: row.invoice_ref,
    };
  });
}

/**
 * Recent Production — latest manufacturing batches for facilities with
 * production enabled. `production_manufacturing_records` can hold several
 * rows per `batch_no` (edits create new rows), so we dedupe to the latest
 * row per batch via ROW_NUMBER before ranking, mirroring the Daily Batch Log
 * report. Reuses that report's `extractBatchSummary` so the raw material /
 * yield / variance figures shown here always match the full report.
 */
async function fetchRecentProduction(sequelize, facilityId, limit = 5) {
  try {
    const { extractBatchSummary } = require("../controller/productionReports");

    const rows = await sequelize.query(
      `
        SELECT
          pr.id, pr.batch_no, pr.production_date, pr.production_line,
          pr.type, pr.status, pr.notes, pr.data, pr.created_by AS creator_name
        FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY batch_no
            ORDER BY created_at DESC, id DESC
          ) AS _rn
          FROM production_manufacturing_records
          WHERE facility_id = :facilityId
            AND LOWER(COALESCE(status, '')) <> 'rejected'
        ) pr
        WHERE pr._rn = 1
        ORDER BY pr.production_date DESC, pr.id DESC
        LIMIT :limit
      `,
      {
        replacements: { facilityId, limit },
        type: QueryTypes.SELECT,
      },
    );

    return rows.map((row) => {
      const summary = extractBatchSummary(row);
      const rawMaterial = summary.rawMaterial;

      return {
        id: summary.id,
        batchNo: summary.batchNo,
        date: summary.date,
        status: summary.status,
        rawMaterialName: rawMaterial?.name || "—",
        rawMaterialQty: rawMaterial?.qty || 0,
        rawMaterialUnit: rawMaterial?.unit || "Kg",
        actualYieldPct: summary.actualYieldPct,
        expectedYieldPct: summary.expectedYieldPct,
        variancePct: summary.variancePct,
        yieldStatus: summary.yieldStatus,
      };
    });
  } catch (err) {
    console.error(
      "[FinancialDashboard] recent production query failed:",
      err.message,
    );
    return [];
  }
}

async function fetchBankAccountBalances(sequelize, facilityId, asOfDate) {
  try {
    const accounts = await sequelize.query(
      `
        SELECT
          ba.id,
          ba.account_name,
          ba.account_number,
          ba.bank_code,
          ba.head AS account_code
        FROM bank_accounts ba
        WHERE ba.facility_id = :facilityId
          AND ba.status = 'active'
        ORDER BY ba.account_name ASC
        LIMIT 50
      `,
      {
        replacements: { facilityId },
        type: QueryTypes.SELECT,
      },
    );
    if (!accounts.length) return [];

    const ids = accounts.map((row) => Number(row.id)).filter((id) => Number.isFinite(id));
    const heads = [
      ...new Set(accounts.map((row) => row.account_code).filter(Boolean)),
    ];

    const [byId, byCode] = await Promise.all([
      ids.length
        ? sequelize.query(
            `
              SELECT bank_account_id AS id, COALESCE(SUM(dr - cr), 0) AS balance
              FROM general_ledger
              WHERE facility_id = :facilityId
                AND transaction_date <= :asOfDate
                AND type != 'opening_balance'
                AND bank_account_id IN (:ids)
              GROUP BY bank_account_id
            `,
            {
              replacements: { facilityId, asOfDate, ids },
              type: QueryTypes.SELECT,
            },
          )
        : Promise.resolve([]),
      heads.length
        ? sequelize.query(
            `
              SELECT account_code AS code, COALESCE(SUM(dr - cr), 0) AS balance
              FROM general_ledger
              WHERE facility_id = :facilityId
                AND transaction_date <= :asOfDate
                AND type != 'opening_balance'
                AND account_code IN (:heads)
                AND bank_account_id IS NULL
              GROUP BY account_code
            `,
            {
              replacements: { facilityId, asOfDate, heads },
              type: QueryTypes.SELECT,
            },
          )
        : Promise.resolve([]),
    ]);

    const idMap = new Map(
      byId.map((row) => [String(row.id), parseFloat(row.balance || 0)]),
    );
    const codeMap = new Map(
      byCode.map((row) => [String(row.code), parseFloat(row.balance || 0)]),
    );

    return accounts.map((row) => ({
      id: row.id,
      name: row.account_name || "Bank Account",
      bankName: row.bank_code || "Bank",
      accountNumber: row.account_number,
      balance:
        idMap.get(String(row.id)) ||
        codeMap.get(String(row.account_code || "")) ||
        0,
    }));
  } catch (err) {
    console.error(
      "[FinancialDashboard] bank balances query failed:",
      err.message,
    );
    return [];
  }
}

/**
 * Top Selling Products — from sales line items (`sales` table). The `sales`
 * table has no facility column of its own, so it is scoped indirectly via
 * `products.facility_id` (every sale references a facility-scoped product).
 * Returns two rankings (by revenue / by units) so the UI can toggle without
 * a round-trip.
 */
async function fetchTopProducts(sequelize, facilityId, fromDate, toDate) {
  const rows = await sequelize.query(
    `
      SELECT
        s.productId AS id,
        p.sku AS product_sku,
        COALESCE(p.name, s.description, 'Unnamed Product') AS product_name,
        COALESCE(NULLIF(TRIM(p.category), ''), 'Uncategorized') AS category,
        COALESCE(SUM(s.quantity), 0) AS units,
        COALESCE(SUM(s.total), 0) AS revenue,
        COALESCE(SUM(s.quantity * COALESCE(p.cost_price, 0)), 0) AS cogs
      FROM sales s
      INNER JOIN products p ON ${sqlEq("p.id", "s.productId")}
      WHERE ${sqlEq("p.facility_id", ":facilityId")}
        AND s.status = 'completed'
        AND s.saleDate >= :fromDate
        AND s.saleDate < DATE_ADD(:toDate, INTERVAL 1 DAY)
      GROUP BY s.productId, product_name, product_sku, category
      HAVING units > 0 OR revenue > 0.001 OR cogs > 0.001
      ORDER BY revenue DESC
      LIMIT 100
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );

  const items = rows.map((row) => ({
    id: row.id,
    sku: row.product_sku || null,
    name: row.product_name,
    category: row.category || "Uncategorized",
    units: parseInt(row.units || 0, 10),
    revenue: parseFloat(row.revenue || 0),
    cogs: parseFloat(row.cogs || 0),
  }));

  const byPrice = [...items].sort((a, b) => b.revenue - a.revenue).slice(0, 5);
  const byUnit = [...items].sort((a, b) => b.units - a.units).slice(0, 5);

  return { byPrice, byUnit, all: items };
}

/**
 * Top Customers — from `sales` line items grouped by customer (the `invoices`
 * table only gets a row for the net receivable, so most historic/cash sales
 * never produced one — sales has the complete transaction history). The
 * `sales` table has no facility column of its own, so it is scoped indirectly
 * via `products.facility_id` (every sale references a facility-scoped
 * product). Orders are approximated as distinct (customer, sale date) pairs
 * since sales has no dedicated order/invoice id. Joined to `customers` only
 * for the display name. Generic "walk in customer" placeholder accounts are
 * excluded — they represent anonymous/one-off buyers, not real repeat
 * customers, so they aren't meaningful in a "top customers" ranking.
 */
async function fetchTopCustomers(sequelize, facilityId, fromDate, toDate) {
  const rows = await sequelize.query(
    `
      SELECT
        s.customerId AS id,
        COALESCE(
          NULLIF(${sqlCol("c.fullname")}, ''),
          NULLIF(${sqlCol("c.store_name")}, ''),
          ${sqlCol("s.customerId")}
        ) AS customer_name,
        COUNT(DISTINCT s.saleDate) AS order_count,
        COALESCE(SUM(s.total), 0) AS revenue
      FROM sales s
      INNER JOIN products p ON p.id = s.productId
      LEFT JOIN customers c
        ON c.customerNo = s.customerId
        AND c.facilityId = p.facility_id
      WHERE p.facility_id = :facilityId
        AND s.status = 'completed'
        AND s.saleDate >= :fromDate
        AND s.saleDate < DATE_ADD(:toDate, INTERVAL 1 DAY)
      GROUP BY s.customerId, customer_name
      HAVING revenue > 0.001
      ORDER BY revenue DESC
      LIMIT 50
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );

  const items = rows
    .map((row) => ({
      id: row.id,
      name: row.customer_name,
      orderCount: parseInt(row.order_count || 0, 10),
      revenue: parseFloat(row.revenue || 0),
    }))
    .filter((row) => {
      const name = String(row.name || "").toLowerCase();
      return (
        !name.includes("walk in customer") &&
        !name.includes("walk-in customer")
      );
    });

  const byPrice = [...items].sort((a, b) => b.revenue - a.revenue).slice(0, 5);
  const byUnit = [...items]
    .sort((a, b) => b.orderCount - a.orderCount)
    .slice(0, 5);

  return { byPrice, byUnit };
}

async function loadAgingConfig(sequelize, facilityId) {
  try {
    const rows = await sequelize.query(
      `SELECT aging_periods FROM business WHERE id = :facilityId LIMIT 1`,
      {
        replacements: { facilityId },
        type: QueryTypes.SELECT,
      },
    );
    return parseAgingConfig(rows[0]?.aging_periods);
  } catch (err) {
    return {
      receivable: [...DEFAULT_AGING_PERIODS],
      payable: [...DEFAULT_AGING_PERIODS],
    };
  }
}

async function fetchReceivablePayableSummary(
  sequelize,
  facilityId,
  asOfDate,
  periodsOverride,
) {
  const stored = await loadAgingConfig(sequelize, facilityId);
  const override =
    periodsOverride &&
    typeof periodsOverride === "object" &&
    !Array.isArray(periodsOverride)
      ? periodsOverride
      : { receivable: periodsOverride };
  const recvPeriods = override.receivable
    ? parseAgingPeriods(override.receivable)
    : stored.receivable;
  const payPeriods = override.payable
    ? parseAgingPeriods(override.payable)
    : stored.payable;
  const recvSql = buildAgingSelectSql(recvPeriods);
  const paySql = buildAgingSelectSql(payPeriods);
  const replacements = { facilityId, asOfDate };
  const [salesRows, purchaseRows] = await Promise.all([
    sequelize.query(
      `
        SELECT ${recvSql.sql}
        FROM (
          SELECT
            i.due_date,
            ${SALES_INVOICE_AMOUNT_DUE_SQL} AS amount_due
          FROM (
            ${SALES_INVOICE_GL_SETTLEMENT_SUBQUERY}
          ) se_tot
          INNER JOIN invoices i
            ON i.invoice_ref = se_tot.invoice_ref
            AND i.facility_id = se_tot.facility_id
            AND i.type = 'sales'
        ) t
        WHERE amount_due > 0.005
      `,
      { replacements, type: QueryTypes.SELECT },
    ),
    sequelize.query(
      `
        SELECT ${paySql.sql}
        FROM (
          SELECT
            i.due_date,
            (i.amount - COALESCE(payments.total_paid, 0)) AS amount_due
          FROM invoices i
          LEFT JOIN (
            SELECT
              gl.reference_number AS transaction_ref,
              gl.facility_id,
              SUM(
                CASE
                  WHEN gl.type = 'bank' THEN gl.cr
                  WHEN gl.type = 'payment' THEN gl.dr
                  ELSE 0
                END
              ) AS total_paid
            FROM general_ledger gl
            INNER JOIN invoices inv
              ON inv.invoice_ref = gl.reference_number
              AND inv.facility_id = gl.facility_id
              AND inv.type = 'purchase'
            WHERE gl.facility_id = :facilityId
              AND gl.type IN ('bank', 'payment')
            GROUP BY gl.reference_number, gl.facility_id
          ) payments
            ON payments.transaction_ref = i.invoice_ref
            AND payments.facility_id = i.facility_id
          WHERE i.type = 'purchase'
            AND i.facility_id = :facilityId
        ) t
        WHERE amount_due > 0.005
      `,
      { replacements, type: QueryTypes.SELECT },
    ),
  ]);

  const ar = mapAgingRow(salesRows[0] || {}, recvSql.buckets);
  const ap = mapAgingRow(purchaseRows[0] || {}, paySql.buckets);
  const receivableAgingBuckets = recvSql.buckets.map(({ key, label }) => ({
    key,
    label,
  }));
  const payableAgingBuckets = paySql.buckets.map(({ key, label }) => ({
    key,
    label,
  }));

  return {
    totalReceivable: ar.total,
    totalPayable: ap.total,
    receivableAging: ar.aging,
    payableAging: ap.aging,
    receivableOpenCount: ar.openCount,
    payableOpenCount: ap.openCount,
    receivableOverdue: ar.overdue,
    payableOverdue: ap.overdue,
    agingBuckets: receivableAgingBuckets,
    payableAgingBuckets,
    agingPeriods: recvSql.cutoffs,
    payableAgingPeriods: paySql.cutoffs,
  };
}

/**
 * Facility-wide customer deposit (advance) and supplier advance balances.
 * Customer deposit: GL type = deposit, credit-heavy (SUM(cr)-SUM(dr)).
 * Supplier advance: unapplied prepaid (accrued/advance/prepayment) plus
 * unmatched overpayments plus goods-in-transit — same pool as Apply advance.
 */
async function fetchAdvanceDepositBalances(sequelize, facilityId, limit = 8) {
  const replacements = { facilityId, rowLimit: limit };
  const supplierBalanceSql = `
    SELECT party_no, party_name, balance
    FROM (
      SELECT
        t.party_no,
        COALESCE(NULLIF(TRIM(si.supplier_name), ''), t.party_no) AS party_name,
        GREATEST(t.accrued_bal, 0)
          + GREATEST(COALESCE(p.prepaid_bal, 0), 0)
          + GREATEST(t.git_bal, 0) AS balance
      FROM (
        SELECT
          SUBSTRING_INDEX(transaction_ref, '-', 2) AS party_no,
          SUM(CASE
            WHEN type IN ('accrued', 'advance', 'prepayment')
            THEN dr - cr ELSE 0
          END) AS accrued_bal,
          SUM(CASE
            WHEN type IN ('goods_in_transit', 'git')
            THEN dr - cr ELSE 0
          END) AS git_bal
        FROM general_ledger
        WHERE facility_id = :facilityId
          AND transaction_ref LIKE 'SUP-%'
          AND type IN (
            'accrued', 'advance', 'prepayment',
            'goods_in_transit', 'git',
            'payable', 'payables', 'payment'
          )
        GROUP BY SUBSTRING_INDEX(transaction_ref, '-', 2)
      ) t
      LEFT JOIN (
        SELECT supplier_number, MAX(supplier_name) AS supplier_name
        FROM suppliersinfo
        WHERE facilityId = :facilityId
        GROUP BY supplier_number
      ) si ON si.supplier_number = t.party_no
      LEFT JOIN (
        SELECT
          SUBSTRING_INDEX(transaction_ref, '-', 2) AS party_no,
          SUM(ref_net) AS prepaid_bal
        FROM (
          SELECT
            transaction_ref,
            GREATEST(0, SUM(dr) - SUM(cr)) AS ref_net
          FROM general_ledger
          WHERE facility_id = :facilityId
            AND transaction_ref LIKE 'SUP-%'
            AND type IN ('payable', 'payables', 'payment')
          GROUP BY transaction_ref
        ) x
        GROUP BY SUBSTRING_INDEX(transaction_ref, '-', 2)
      ) p ON p.party_no = t.party_no
    ) supplier_adv
    WHERE balance >= 0.05
  `;
  const [customerRows, customerTotalRows, supplierRows, supplierTotalRows] =
    await Promise.all([
      sequelize.query(
        `
          SELECT
            gl.transaction_ref AS party_no,
            COALESCE(
              NULLIF(TRIM(c.fullname), ''),
              NULLIF(TRIM(c.store_name), ''),
              NULLIF(TRIM(c.company_name), ''),
              gl.transaction_ref
            ) AS party_name,
            GREATEST(COALESCE(SUM(gl.cr) - SUM(gl.dr), 0), 0) AS balance
          FROM general_ledger gl
          LEFT JOIN customers c
            ON c.customerNo = gl.transaction_ref
            AND c.facilityId = gl.facility_id
          WHERE gl.facility_id = :facilityId
            AND gl.type = 'deposit'
            AND gl.transaction_ref IS NOT NULL
            AND gl.transaction_ref != ''
          GROUP BY
            gl.transaction_ref,
            c.fullname,
            c.store_name,
            c.company_name
          HAVING GREATEST(COALESCE(SUM(gl.cr) - SUM(gl.dr), 0), 0) >= 0.05
          ORDER BY balance DESC
          LIMIT :rowLimit
        `,
        { replacements, type: QueryTypes.SELECT },
      ),
      sequelize.query(
        `
          SELECT COALESCE(SUM(party_balance), 0) AS total_balance,
                 COUNT(*) AS party_count
          FROM (
            SELECT
              GREATEST(COALESCE(SUM(cr) - SUM(dr), 0), 0) AS party_balance
            FROM general_ledger
            WHERE facility_id = :facilityId
              AND type = 'deposit'
              AND transaction_ref IS NOT NULL
              AND transaction_ref != ''
            GROUP BY transaction_ref
            HAVING GREATEST(COALESCE(SUM(cr) - SUM(dr), 0), 0) >= 0.05
          ) t
        `,
        { replacements: { facilityId }, type: QueryTypes.SELECT },
      ),
      sequelize.query(
        `
          ${supplierBalanceSql}
          ORDER BY balance DESC
          LIMIT :rowLimit
        `,
        { replacements, type: QueryTypes.SELECT },
      ),
      sequelize.query(
        `
          SELECT
            COALESCE(SUM(balance), 0) AS total_balance,
            COUNT(*) AS party_count
          FROM (
            ${supplierBalanceSql}
          ) supplier_advances
        `,
        { replacements: { facilityId }, type: QueryTypes.SELECT },
      ),
    ]);

  const mapParties = (rows) =>
    (rows || []).map((row) => ({
      partyNo: row.party_no,
      partyName: row.party_name || row.party_no,
      balance: parseFloat(row.balance || 0),
    }));

  return {
    customerDeposits: {
      total: parseFloat(customerTotalRows[0]?.total_balance || 0),
      count: parseInt(customerTotalRows[0]?.party_count || 0, 10),
      parties: mapParties(customerRows),
    },
    supplierAdvances: {
      total: parseFloat(supplierTotalRows[0]?.total_balance || 0),
      count: parseInt(supplierTotalRows[0]?.party_count || 0, 10),
      parties: mapParties(supplierRows),
    },
  };
}

async function fetchSalesByCategoryAndSupplier(
  sequelize,
  facilityId,
  fromDate,
  toDate,
) {
  const byCategory = await sequelize.query(
    `
      SELECT
        COALESCE(NULLIF(TRIM(p.category), ''), 'Uncategorized') AS name,
        COALESCE(SUM(s.quantity), 0) AS units,
        COALESCE(SUM(s.total), 0) AS revenue,
        COALESCE(SUM(s.quantity * COALESCE(p.cost_price, 0)), 0) AS cogs
      FROM sales s
      INNER JOIN products p ON ${sqlEq("p.id", "s.productId")}
      WHERE ${sqlEq("p.facility_id", ":facilityId")}
        AND s.status = 'completed'
        AND s.saleDate >= :fromDate
        AND s.saleDate < DATE_ADD(:toDate, INTERVAL 1 DAY)
      GROUP BY COALESCE(NULLIF(TRIM(p.category), ''), 'Uncategorized')
      HAVING revenue > 0.001 OR cogs > 0.001
      ORDER BY revenue DESC
      LIMIT 50
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );

  const bySupplier = await sequelize.query(
    `
      SELECT
        COALESCE(
          NULLIF(${sqlCol("TRIM(si.supplier_name)")}, ''),
          NULLIF(${sqlCol("TRIM(si.company_name)")}, ''),
          NULLIF(CONCAT('Supplier ', p.supplier_id), 'Supplier '),
          'No Supplier'
        ) AS name,
        COALESCE(SUM(s.quantity), 0) AS units,
        COALESCE(SUM(s.total), 0) AS revenue
      FROM sales s
      INNER JOIN products p ON ${sqlEq("p.id", "s.productId")}
      LEFT JOIN suppliersinfo si
        ON si.supplier_number = p.supplier_id
        AND si.facilityId = p.facility_id
      WHERE ${sqlEq("p.facility_id", ":facilityId")}
        AND s.status = 'completed'
        AND s.saleDate >= :fromDate
        AND s.saleDate < DATE_ADD(:toDate, INTERVAL 1 DAY)
      GROUP BY COALESCE(
          NULLIF(${sqlCol("TRIM(si.supplier_name)")}, ''),
          NULLIF(${sqlCol("TRIM(si.company_name)")}, ''),
          NULLIF(CONCAT('Supplier ', p.supplier_id), 'Supplier '),
          'No Supplier'
        )
      HAVING revenue > 0.001
      ORDER BY revenue DESC
      LIMIT 12
    `,
    {
      replacements: { facilityId, fromDate, toDate },
      type: QueryTypes.SELECT,
    },
  );

  return {
    byCategory: byCategory.map((r) => ({
      name: r.name,
      units: parseInt(r.units || 0, 10),
      revenue: parseFloat(r.revenue || 0),
      cogs: parseFloat(r.cogs || 0),
    })),
    bySupplier: bySupplier.map((r) => ({
      name: r.name,
      units: parseInt(r.units || 0, 10),
      revenue: parseFloat(r.revenue || 0),
    })),
  };
}

async function fetchOutstandingBills(sequelize, facilityId) {
  const purchases = await sequelize.query(
    `
      SELECT
        i.invoice_ref AS ref,
        COALESCE(i.ref_number, i.invoice_ref) AS invoice_no,
        COALESCE(si.supplier_name, i.customerNo, 'Supplier') AS party,
        i.amount,
        COALESCE(payments.total_paid, 0) AS total_paid,
        (i.amount - COALESCE(payments.total_paid, 0)) AS amount_due,
        i.due_date,
        i.created_at AS bill_date
      FROM invoices i
      LEFT JOIN suppliersinfo si
        ON ${sqlEq("si.supplier_number", "i.customerNo")}
        AND ${sqlEq("si.facilityId", "i.facility_id")}
      LEFT JOIN (
        SELECT
          gl.reference_number AS transaction_ref,
          gl.facility_id,
          SUM(
            CASE
              WHEN gl.type = 'bank' THEN gl.cr
              WHEN gl.type = 'payment' THEN gl.dr
              ELSE 0
            END
          ) AS total_paid
        FROM general_ledger gl
        INNER JOIN invoices inv
          ON inv.invoice_ref = gl.reference_number
          AND inv.facility_id = gl.facility_id
          AND inv.type = 'purchase'
        WHERE gl.facility_id = :facilityId
          AND gl.type IN ('bank', 'payment')
        GROUP BY gl.reference_number, gl.facility_id
      ) payments
        ON ${sqlEq("payments.transaction_ref", "i.invoice_ref")}
        AND ${sqlEq("payments.facility_id", "i.facility_id")}
      WHERE i.type = 'purchase'
        AND i.facility_id = :facilityId
      HAVING amount_due >= 0.05
      ORDER BY i.due_date ASC
      LIMIT 20
    `,
    { replacements: { facilityId }, type: QueryTypes.SELECT },
  );

  const expenses = await sequelize.query(
    `
      SELECT
        e.expense_id AS ref,
        e.request_no AS invoice_no,
        COALESCE(NULLIF(e.particulars, ''), e.type_of_expenses, 'Expense') AS party,
        e.amount AS amount_due,
        e.amount,
        0 AS total_paid,
        e.date AS due_date,
        e.date AS bill_date,
        e.status
      FROM expense e
      WHERE e.facilityId = :facilityId
        AND LOWER(IFNULL(e.status, '')) NOT IN ('paid', 'completed', 'cancelled', 'rejected')
        AND e.amount > 0.005
      ORDER BY e.date ASC
      LIMIT 20
    `,
    { replacements: { facilityId }, type: QueryTypes.SELECT },
  );

  const purchaseItems = purchases
    .map((r) => ({
      ref: r.ref,
      invoiceNo: r.invoice_no,
      party: r.party,
      amountDue: parseFloat(r.amount_due || 0),
      dueDate: r.due_date,
      kind: "purchase",
    }))
    .filter((r) => r.amountDue >= 0.05)
    .slice(0, 20);
  const expenseItems = expenses.map((r) => ({
    ref: r.ref,
    invoiceNo: r.invoice_no,
    party: r.party,
    amountDue: parseFloat(r.amount_due || 0),
    dueDate: r.due_date,
    kind: "expense",
    status: r.status,
  }));

  return {
    purchases: purchaseItems,
    expenses: expenseItems,
    purchasesTotal: purchaseItems.reduce((s, i) => s + i.amountDue, 0),
    expensesTotal: expenseItems.reduce((s, i) => s + i.amountDue, 0),
  };
}

function withDashboardFallback(label, fallback, promise) {
  const startedAt = Date.now();
  return Promise.resolve(promise)
    .then((value) => {
      console.log(
        `[FinancialDashboard] ${label} ${Date.now() - startedAt}ms`,
      );
      return value;
    })
    .catch((err) => {
      console.error(
        `[FinancialDashboard] ${label} failed after ${Date.now() - startedAt}ms:`,
        err.message,
      );
      return fallback;
    });
}

const EMPTY_PERIOD_TOTALS = {
  totalRevenue: 0,
  totalIncome: 0,
  totalExpenses: 0,
  cogs: 0,
  grossProfit: 0,
  operatingExpenses: 0,
  netProfit: 0,
};

async function buildFinancialDashboardOverview(sequelize, options) {
  const { facilityId, from, to } = options;
  const defaults = getDefaultPeriod();
  const fromDate = convertQueryDate(from) || defaults.fromDate;
  const toDate = convertQueryDate(to) || defaults.toDate;
  const prior = getPriorPeriod(fromDate, toDate);
  const coaMap = await withDashboardFallback(
    "chart of accounts",
    new Map(),
    fetchCoaClassMap(sequelize, facilityId),
  );

  const [
    currentTotals,
    priorTotals,
    cashBalances,
    profitLossTrend,
    operatingExpenseResult,
    recentActivity,
    recentProduction,
    bankAccounts,
    topProducts,
    topCustomers,
    arAp,
    salesBreakdown,
    outstandingBills,
    advanceDepositBalances,
  ] = await Promise.all([
    withDashboardFallback(
      "period totals",
      EMPTY_PERIOD_TOTALS,
      fetchPeriodTotals(sequelize, facilityId, fromDate, toDate, coaMap),
    ),
    withDashboardFallback(
      "prior period totals",
      EMPTY_PERIOD_TOTALS,
      fetchPeriodTotals(sequelize, facilityId, prior.fromDate, prior.toDate, coaMap),
    ),
    withDashboardFallback(
      "cash in bank",
      { cashInBank: 0, priorCashInBank: 0 },
      fetchCashInBank(sequelize, facilityId, toDate, prior.toDate),
    ),
    withDashboardFallback(
      "profit and loss trend",
      [],
      fetchProfitLossTrend(sequelize, facilityId, fromDate, toDate, coaMap),
    ),
    withDashboardFallback(
      "operating expenses",
      { source: "operating_expenses", items: [] },
      fetchOperatingExpenseBreakdown(sequelize, facilityId, fromDate, toDate),
    ),
    withDashboardFallback("recent activity", [], fetchRecentActivity(sequelize, facilityId, 5)),
    withDashboardFallback(
      "recent production",
      [],
      fetchRecentProduction(sequelize, facilityId, 5),
    ),
    withDashboardFallback(
      "bank accounts",
      [],
      fetchBankAccountBalances(sequelize, facilityId, toDate),
    ),
    withDashboardFallback(
      "top products",
      { byPrice: [], byUnit: [], all: [] },
      fetchTopProducts(sequelize, facilityId, fromDate, toDate),
    ),
    withDashboardFallback(
      "top customers",
      { byPrice: [], byUnit: [] },
      fetchTopCustomers(sequelize, facilityId, fromDate, toDate),
    ),
    withDashboardFallback(
      "receivables payables",
      {
        totalReceivable: 0,
        totalPayable: 0,
        receivableAging: emptyAgingMap(DEFAULT_AGING_PERIODS),
        payableAging: emptyAgingMap(DEFAULT_AGING_PERIODS),
        receivableOpenCount: 0,
        payableOpenCount: 0,
        receivableOverdue: 0,
        payableOverdue: 0,
        agingBuckets: [],
        payableAgingBuckets: [],
        agingPeriods: DEFAULT_AGING_PERIODS,
        payableAgingPeriods: DEFAULT_AGING_PERIODS,
      },
      fetchReceivablePayableSummary(
        sequelize,
        facilityId,
        toDate,
        options.agingPeriods || options.payableAgingPeriods
          ? {
              receivable: options.agingPeriods,
              payable: options.payableAgingPeriods,
            }
          : undefined,
      ),
    ),
    withDashboardFallback(
      "sales breakdown",
      { byCategory: [], bySupplier: [] },
      fetchSalesByCategoryAndSupplier(sequelize, facilityId, fromDate, toDate),
    ),
    withDashboardFallback(
      "outstanding bills",
      { purchases: [], expenses: [], purchasesTotal: 0, expensesTotal: 0 },
      fetchOutstandingBills(sequelize, facilityId),
    ),
    withDashboardFallback(
      "advance deposit balances",
      {
        customerDeposits: { total: 0, count: 0, parties: [] },
        supplierAdvances: { total: 0, count: 0, parties: [] },
      },
      fetchAdvanceDepositBalances(sequelize, facilityId, 8),
    ),
  ]);

  const operatingExpenses = operatingExpenseResult.items || [];
  const operatingTotal = operatingExpenses.reduce(
    (sum, item) => sum + item.amount,
    0,
  );

  const incomeChange = pctChange(
    currentTotals.totalRevenue,
    priorTotals.totalRevenue,
  );
  const expenseChange = pctChange(
    currentTotals.totalExpenses,
    priorTotals.totalExpenses,
  );
  const netProfitChange = pctChange(
    currentTotals.netProfit,
    priorTotals.netProfit,
  );
  const cashInBank = cashBalances.cashInBank || 0;
  const cashChange = pctChange(cashInBank, cashBalances.priorCashInBank);
  const cogsChange = pctChange(currentTotals.cogs, priorTotals.cogs);
  const gpChange = pctChange(currentTotals.grossProfit, priorTotals.grossProfit);
  const opexChange = pctChange(
    currentTotals.operatingExpenses,
    priorTotals.operatingExpenses,
  );

  return {
    period: { from: fromDate, to: toDate },
    kpis: {
      totalRevenue: currentTotals.totalRevenue,
      totalIncome: currentTotals.totalRevenue,
      totalExpenses: currentTotals.totalExpenses,
      cogs: currentTotals.cogs,
      grossProfit: currentTotals.grossProfit,
      operatingExpenses: currentTotals.operatingExpenses,
      netProfit: currentTotals.netProfit,
      cashInBank,
      incomeChange: incomeChange.value,
      revenueChange: incomeChange.value,
      expenseChange: expenseChange.value,
      cogsChange: cogsChange.value,
      grossProfitChange: gpChange.value,
      operatingExpensesChange: opexChange.value,
      netProfitChange: netProfitChange.value,
      cashChange: cashChange.value,
      incomeChangeLabel: incomeChange.label,
      revenueChangeLabel: incomeChange.label,
      expenseChangeLabel: expenseChange.label,
      cogsChangeLabel: cogsChange.label,
      grossProfitChangeLabel: gpChange.label,
      operatingExpensesChangeLabel: opexChange.label,
      netProfitChangeLabel: netProfitChange.label,
      cashChangeLabel: cashChange.label,
    },
    profitLossTrend,
    operatingExpenseBreakdown: operatingExpenses,
    operatingExpensesTotal: operatingTotal,
    operatingExpenseSource: operatingExpenseResult.source,
    recentActivity,
    recentProduction,
    bankAccounts,
    topProducts,
    topCustomers,
    receivablesPayables: arAp,
    salesByCategory: salesBreakdown.byCategory,
    salesBySupplier: salesBreakdown.bySupplier,
    outstandingBills,
    advanceDepositBalances,
  };
}

module.exports = {
  convertQueryDate,
  getDefaultPeriod,
  buildFinancialDashboardOverview,
  fetchReceivablePayableSummary,
  fetchAdvanceDepositBalances,
};
