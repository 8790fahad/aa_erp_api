"use strict";

const fs = require("fs");
const readline = require("readline");

const file = "C:/Users/Microsoft/Downloads/nexifour_db_3/nexifour_db (3).sql";
const customers = {
  "CUS-2061": "ASHIRU ALI YAMMUSA",
  "CUS-2097": "ASHIRU ALI MUHAMMED VENTURES",
  "CUS-3512": "ALIYU ASHIRU ALI",
};

function splitTuples(line) {
  const parts = [];
  let start = -1;
  let depth = 0;
  let quote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "'") quote = false;
      continue;
    }
    if (ch === "'") {
      quote = true;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && start >= 0) {
        parts.push(line.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return parts;
}

function fieldsOf(tuple) {
  const body = tuple.slice(1, -1);
  const fields = [];
  let cur = "";
  let quote = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      cur += ch;
      if (ch === "\\") {
        cur += body[++i] || "";
        continue;
      }
      if (ch === "'") quote = false;
      continue;
    }
    if (ch === "'") {
      quote = true;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      fields.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  fields.push(cur.trim());
  return fields;
}

const lines = [];
let inCustomer = false;
const rl = readline.createInterface({
  input: fs.createReadStream(file),
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (line.startsWith("INSERT INTO `customer_entries`")) inCustomer = true;
  else if (inCustomer && line.startsWith("INSERT INTO `") && !line.startsWith("INSERT INTO `customer_entries`")) {
    inCustomer = false;
  }
  if (!inCustomer || !line.includes("125x36")) return;
  for (const tuple of splitTuples(line)) {
    if (!tuple.includes("125x36")) continue;
    const f = fieldsOf(tuple);
    const customer = String(f[1] || "").replace(/'/g, "");
    if (!customers[customer]) continue;
    lines.push({
      customer,
      name: customers[customer],
      description: String(f[2] || "").replace(/'/g, ""),
      qtyOut: Number(f[4]),
      cost: Number(f[5]),
      receipt: String(f[8] || "").replace(/'/g, ""),
      at: String(f[10] || "").replace(/'/g, ""),
      branch: f[15],
      type: String(f[12] || "").replace(/'/g, ""),
    });
  }
});

rl.on("close", () => {
  const byInvoice = new Map();
  for (const row of lines) {
    const key = row.customer + "|" + row.receipt;
    if (!byInvoice.has(key)) byInvoice.set(key, []);
    byInvoice.get(key).push(row);
  }
  const hits = [];
  for (const [key, rows] of byInvoice) {
    const qty = rows.reduce((s, r) => s + (Number.isFinite(r.qtyOut) ? r.qtyOut : 0), 0);
    const amount = rows.reduce((s, r) => s + r.qtyOut * r.cost, 0);
    if (qty === 2 || rows.some((r) => r.qtyOut === 2)) {
      hits.push({ key, qty, amount, rows });
    }
  }
  console.log("matching invoices", hits.length);
  for (const hit of hits) {
    const r = hit.rows[0];
    console.log(
      `${r.receipt} ${r.at.slice(0, 10)} ${r.name} qty ${hit.qty} amount ${hit.amount} lines ${hit.rows.length}`,
    );
    for (const line of hit.rows) {
      console.log(`  qty ${line.qtyOut} @ ${line.cost} branch ${line.branch}`);
    }
  }
  console.log("all rafa lines", lines.length);
  for (const line of lines) console.log(JSON.stringify(line));
});
