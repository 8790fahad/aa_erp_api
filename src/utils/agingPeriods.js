"use strict";

const DEFAULT_AGING_PERIODS = [30, 60, 90];
const MIN_AGING_PERIODS = 1;
const MAX_AGING_PERIODS = 5;
const MAX_AGING_DAYS = 3650;

function normalizeAgingPeriods(input) {
  const nums = (Array.isArray(input) ? input : DEFAULT_AGING_PERIODS)
    .map((n) => parseInt(n, 10))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= MAX_AGING_DAYS);
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  if (!unique.length) return [...DEFAULT_AGING_PERIODS];
  return unique.slice(0, MAX_AGING_PERIODS);
}

function coerceAgingValue(raw) {
  let value = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch (_) {
      if (trimmed.includes(",")) return trimmed.split(",");
      return [trimmed];
    }
  }
  return value;
}

function parseAgingConfig(raw) {
  const value = coerceAgingValue(raw);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const shared = value.receivable || value.payable || value.aging;
    return {
      receivable: normalizeAgingPeriods(value.receivable || shared),
      payable: normalizeAgingPeriods(value.payable || shared),
    };
  }
  const periods = normalizeAgingPeriods(value);
  return { receivable: [...periods], payable: [...periods] };
}

function stringifyAgingConfig(config) {
  const parsed = parseAgingConfig(config);
  return JSON.stringify({
    receivable: parsed.receivable,
    payable: parsed.payable,
  });
}

function parseAgingPeriods(raw, kind = "receivable") {
  const config = parseAgingConfig(raw);
  return kind === "payable" ? config.payable : config.receivable;
}

function agingBucketsFromPeriods(periods) {
  const cutoffs = normalizeAgingPeriods(periods);
  const buckets = [
    { key: "current", label: "Current", minDays: null, maxDays: 0 },
  ];
  let prev = 0;
  for (const max of cutoffs) {
    const min = prev + 1;
    buckets.push({
      key: `${min}_${max}`,
      label: `${min}–${max}`,
      minDays: min,
      maxDays: max,
    });
    prev = max;
  }
  buckets.push({
    key: `${prev}_plus`,
    label: `${prev}+`,
    minDays: prev + 1,
    maxDays: null,
  });
  return { cutoffs, buckets };
}

function emptyAgingMap(periods) {
  const { buckets } = agingBucketsFromPeriods(periods);
  const out = {};
  for (const bucket of buckets) out[bucket.key] = 0;
  return out;
}

function agingSqlAlias(key) {
  return key === "current" ? "current_amt" : `d_${key}`;
}

function buildAgingSelectSql(periods) {
  const { cutoffs, buckets } = agingBucketsFromPeriods(periods);
  const parts = [
    "COUNT(*) AS open_count",
    "COALESCE(SUM(amount_due), 0) AS total",
  ];

  for (const bucket of buckets) {
    const alias = agingSqlAlias(bucket.key);
    if (bucket.key === "current") {
      parts.push(
        `COALESCE(SUM(CASE WHEN due_date IS NULL OR due_date >= :asOfDate THEN amount_due ELSE 0 END), 0) AS \`${alias}\``,
      );
      continue;
    }
    if (bucket.maxDays == null) {
      const olderThan = Math.max(0, bucket.minDays - 1);
      parts.push(
        `COALESCE(SUM(CASE WHEN due_date < DATE_SUB(:asOfDate, INTERVAL ${olderThan} DAY) THEN amount_due ELSE 0 END), 0) AS \`${alias}\``,
      );
      continue;
    }
    const upperExclusiveDays = Math.max(0, bucket.minDays - 1);
    parts.push(
      `COALESCE(SUM(CASE
        WHEN due_date < DATE_SUB(:asOfDate, INTERVAL ${upperExclusiveDays} DAY)
          AND due_date >= DATE_SUB(:asOfDate, INTERVAL ${bucket.maxDays} DAY)
        THEN amount_due ELSE 0 END), 0) AS \`${alias}\``,
    );
  }

  return { sql: parts.join(",\n          "), cutoffs, buckets };
}

function mapAgingRow(row, buckets) {
  const total = parseFloat(row.total || 0);
  const aging = {};
  for (const bucket of buckets) {
    const alias = agingSqlAlias(bucket.key);
    aging[bucket.key] = parseFloat(
      row[alias] ?? row[alias.toLowerCase()] ?? 0,
    );
  }
  const current = aging.current || 0;
  return {
    total,
    openCount: parseInt(row.open_count || 0, 10),
    overdue: total - current,
    aging,
  };
}

module.exports = {
  DEFAULT_AGING_PERIODS,
  MIN_AGING_PERIODS,
  MAX_AGING_PERIODS,
  MAX_AGING_DAYS,
  normalizeAgingPeriods,
  parseAgingPeriods,
  parseAgingConfig,
  stringifyAgingConfig,
  agingBucketsFromPeriods,
  emptyAgingMap,
  buildAgingSelectSql,
  mapAgingRow,
};
