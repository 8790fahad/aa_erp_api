"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { Op } = require("sequelize");

const FACILITY = "094c6e1e-dd07-48c4-a344-6e9d58cd7861";

function emptyTables() {
  return { workflows: [], fulfillments: [] };
}

const committed = emptyTables();
const copies = new WeakMap();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function resetStore() {
  const fresh = emptyTables();
  committed.workflows = fresh.workflows;
  committed.fulfillments = fresh.fulfillments;
}

function matchWhere(row, where) {
  if (!where) return true;
  for (const key of Reflect.ownKeys(where)) {
    if (key === Op.or) {
      if (!where[key].some((clause) => matchWhere(row, clause))) return false;
      continue;
    }
    const expected = where[key];
    if (
      expected &&
      typeof expected === "object" &&
      !Array.isArray(expected)
    ) {
      if (Object.prototype.hasOwnProperty.call(expected, Op.in)) {
        if (!expected[Op.in].includes(row[key])) return false;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(expected, Op.ne)) {
        if (row[key] === expected[Op.ne]) return false;
        continue;
      }
    }
    if (row[key] !== expected) return false;
  }
  return true;
}

function view(transaction) {
  if (!transaction) return committed;
  if (!copies.has(transaction)) copies.set(transaction, clone(committed));
  return copies.get(transaction);
}

function makeTx() {
  const tx = {
    LOCK: { UPDATE: "UPDATE" },
    async commit() {
      const next = clone(view(tx));
      committed.workflows = next.workflows;
      committed.fulfillments = next.fulfillments;
      copies.delete(tx);
    },
    async rollback() {
      copies.delete(tx);
    },
  };
  copies.set(tx, clone(committed));
  return tx;
}

function wrapWorkflow(row) {
  return Object.assign(row, {
    toJSON() {
      return { ...row };
    },
    changed() {},
  });
}

function wrapPack(row) {
  return Object.assign(row, {
    toJSON() {
      return { ...row, lines: row.lines || [] };
    },
    async save() {
      return this;
    },
  });
}

const db = {
  sequelize: {
    transaction: async () => makeTx(),
    async query() {
      return [];
    },
    QueryTypes: { SELECT: "SELECT" },
  },
  SaleWorkflow: {
    async findOne(options) {
      const row = view(options && options.transaction).workflows.find((item) =>
        matchWhere(item, options && options.where),
      );
      return row ? wrapWorkflow(row) : null;
    },
    async update(values, options) {
      const rows = view(options && options.transaction).workflows.filter((item) =>
        matchWhere(item, options && options.where),
      );
      for (const row of rows) Object.assign(row, values);
      return [rows.length];
    },
  },
  SaleFulfillment: {
    async findAll(options) {
      return view(options && options.transaction)
        .fulfillments.filter((item) => matchWhere(item, options && options.where))
        .map((item) => wrapPack(item));
    },
    async findOne(options) {
      const row = view(options && options.transaction).fulfillments.find((item) =>
        matchWhere(item, options && options.where),
      );
      return row ? wrapPack(row) : null;
    },
    async findByPk(id, options) {
      const row = view(options && options.transaction).fulfillments.find(
        (item) => item.id === id,
      );
      return row ? wrapPack(row) : null;
    },
  },
  SaleFulfillmentLine: {
    async findAll() {
      return [];
    },
  },
};

const modelsPath = require.resolve("../models");
const fakeModels = new Module(modelsPath);
fakeModels.filename = modelsPath;
fakeModels.loaded = true;
fakeModels.exports = db;
require.cache[modelsPath] = fakeModels;

const mailPath = require.resolve("../services/workflowMail");
const fakeMail = new Module(mailPath);
fakeMail.filename = mailPath;
fakeMail.loaded = true;
fakeMail.exports = { notifySaleWorkflow() {} };
require.cache[mailPath] = fakeMail;

delete require.cache[require.resolve("../controller/saleWorkflow")];
const {
  recordDocumentPrint,
  markFulfillmentPrinted,
  listWarehouseRequests,
} = require("../controller/saleWorkflow");

function resCapture() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function seedSeparatedInvoice(ref, extras = {}) {
  committed.workflows.push({
    id: extras.workflow_id || 8814,
    facility_id: FACILITY,
    sale_code: ref,
    customer_no: "CUS-4298",
    customer_name: "ISMAIL GARBA",
    payment_type: "transfer",
    status: extras.status || "invoice_separation",
    amount: "128000.00",
    branch_id: 48,
    hold_overnight: false,
    history: extras.history || [
      {
        status: "invoice_separation",
        at: "2026-11-27T11:32:55.587Z",
        by: "USER-112",
        note: "Ready for invoice separation by branch",
      },
    ],
    notes: null,
    updated_by: "USER-112",
    assigned_cashier_id: null,
    assigned_cashier_name: null,
  });
  committed.fulfillments.push({
    id: extras.pack_id || 90,
    facility_id: FACILITY,
    sale_code: ref,
    branch_id: 48,
    pack_code: `${ref}-B48`,
    status: extras.pack_status || "pending",
    printed_at: extras.printed_at || null,
    collected_at: null,
    created_by: "USER-112",
    updated_by: "USER-112",
    lines: [
      {
        id: 1,
        product_id: "P002",
        item_name: "IRS Pasta",
        qty: 10,
        qty_collected: 0,
      },
    ],
  });
}

test("recording a goods issue print sends the sale from separation to warehouse collection", async () => {
  resetStore();
  seedSeparatedInvoice("INV-7382");
  const res = resCapture();

  await recordDocumentPrint(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-7382",
        document: "goods_issue",
        updated_by: "USER-78",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.goods_issue_printed, true);
  assert.equal(committed.workflows[0].status, "warehouse_picking");
  const notes = (committed.workflows[0].history || []).map((h) => h.note);
  assert.ok(notes.some((note) => /Goods issue note printed/i.test(note)));
  assert.ok(
    notes.some((note) => /ready for warehouse collection/i.test(note)),
  );
  assert.equal(committed.fulfillments[0].status, "printed");
  assert.ok(committed.fulfillments[0].printed_at);
});

test("marking a branch copy printed also moves the sale to warehouse collection", async () => {
  resetStore();
  seedSeparatedInvoice("INV-7382");
  const res = resCapture();

  await markFulfillmentPrinted(
    {
      body: {
        facilityId: FACILITY,
        id: 90,
        packCode: "INV-7382-B48",
        updated_by: "USER-78",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(committed.workflows[0].status, "warehouse_picking");
  assert.equal(committed.fulfillments[0].status, "printed");
});

test("warehouse lookup releases a sale whose GIN copy is printed but still on Invoice Separation", async () => {
  resetStore();
  seedSeparatedInvoice("INV-7382", {
    pack_status: "printed",
    printed_at: "2026-11-27T11:33:12.000Z",
  });
  const res = resCapture();

  await listWarehouseRequests(
    {
      query: {
        facilityId: FACILITY,
        saleCode: "INV-7382",
        userId: "USER-89",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(committed.workflows[0].status, "warehouse_picking");
  assert.equal(res.body.results[0].sale_code, "INV-7382");
});

test("auto-print of a goods issue note records the print so warehouse can collect it", () => {
  const source = fs.readFileSync(
    path.join(
      __dirname,
      "../../../aa_erp_ui/src/components/pages/sales/InvoicePreview.jsx",
    ),
    "utf8",
  );
  const autoStart = source.indexOf("didAutoPrintRef.current = true");
  const nextBranch = source.indexOf("if (showThermalDeliveryOrder)", autoStart);
  assert.ok(autoStart > 0);
  assert.ok(nextBranch > autoStart);
  const slice = source.slice(autoStart, nextBranch);
  assert.match(slice, /recordPrint\("goods_issue"\)/);
});
