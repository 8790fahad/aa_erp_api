"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { Op } = require("sequelize");

const FACILITY = "094c6e1e-dd07-48c4-a344-6e9d58cd7861";

function emptyTables() {
  return {
    invoices: [],
    ledger: [],
    storeEntries: [],
    customerEntries: [],
    supplierEntries: [],
    workflows: [],
    fulfillments: [],
    fulfillmentLines: [],
    notifications: [],
  };
}

const committed = emptyTables();
const ledgerWrites = [];
let failWorkflowDestroy = false;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function resetStore() {
  const fresh = emptyTables();
  for (const key of Object.keys(committed)) committed[key] = fresh[key];
  ledgerWrites.length = 0;
  failWorkflowDestroy = false;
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
      !Array.isArray(expected) &&
      Object.prototype.hasOwnProperty.call(expected, Op.in)
    ) {
      if (!expected[Op.in].includes(row[key])) return false;
      continue;
    }
    if (row[key] !== expected) return false;
  }
  return true;
}

const copies = new WeakMap();

function view(transaction) {
  if (!transaction) return committed;
  if (!copies.has(transaction)) copies.set(transaction, clone(committed));
  return copies.get(transaction);
}

function destroyFrom(listName, options) {
  const list = view(options && options.transaction)[listName];
  const before = list.length;
  const kept = list.filter((row) => !matchWhere(row, options && options.where));
  list.length = 0;
  list.push(...kept);
  return before - kept.length;
}

function findFrom(listName, options) {
  return view(options && options.transaction)[listName].filter((row) =>
    matchWhere(row, options && options.where),
  );
}

function makeTx() {
  const tx = {
    LOCK: { UPDATE: "UPDATE" },
    async commit() {
      const next = clone(view(tx));
      for (const key of Object.keys(committed)) committed[key] = next[key];
      copies.delete(tx);
    },
    async rollback() {
      copies.delete(tx);
    },
  };
  copies.set(tx, clone(committed));
  return tx;
}

const db = {
  sequelize: {
    transaction: async () => makeTx(),
  },
  Invoice: {
    async findOne(options) {
      return findFrom("invoices", options)[0] || null;
    },
    async destroy(options) {
      return destroyFrom("invoices", options);
    },
  },
  GeneralLedger: {
    async destroy(options) {
      return destroyFrom("ledger", options);
    },
    async create(row) {
      ledgerWrites.push(row);
      throw new Error("ledger write should not run in this test");
    },
    async bulkCreate(rows) {
      ledgerWrites.push(...rows);
      throw new Error("ledger write should not run in this test");
    },
  },
  StoreEntry: {
    async destroy(options) {
      return destroyFrom("storeEntries", options);
    },
  },
  CustomerEntry: {
    async destroy(options) {
      return destroyFrom("customerEntries", options);
    },
    async create(row) {
      ledgerWrites.push(row);
      throw new Error("customer receipt should not run in this test");
    },
  },
  SupplierEntry: {
    async destroy(options) {
      return destroyFrom("supplierEntries", options);
    },
  },
  SaleFulfillment: {
    async findAll(options) {
      return findFrom("fulfillments", options);
    },
    async destroy(options) {
      return destroyFrom("fulfillments", options);
    },
  },
  SaleFulfillmentLine: {
    async destroy(options) {
      return destroyFrom("fulfillmentLines", options);
    },
  },
  SaleWorkflow: {
    async findOne(options) {
      return findFrom("workflows", options)[0] || null;
    },
    async destroy(options) {
      if (failWorkflowDestroy) {
        throw new Error("workflow delete failed");
      }
      return destroyFrom("workflows", options);
    },
    async update(values, options) {
      const rows = findFrom("workflows", options);
      for (const row of rows) Object.assign(row, values);
      return [rows.length];
    },
  },
  notifications: {
    async destroy(options) {
      return destroyFrom("notifications", options);
    },
  },
  users: {
    async findByPk() {
      return null;
    },
  },
};

const modelsPath = require.resolve("../models");
const fakeModels = new Module(modelsPath);
fakeModels.filename = modelsPath;
fakeModels.loaded = true;
fakeModels.exports = db;
require.cache[modelsPath] = fakeModels;

delete require.cache[require.resolve("../controller/invoiceCorrection")];
delete require.cache[require.resolve("../controller/saleWorkflow")];
const { deleteInvoiceWithLedger } = require("../controller/invoiceCorrection");
const {
  advanceSaleWorkflow,
  cashierConfirmPayment,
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

function seedSale(ref, extras = {}) {
  committed.invoices.push({
    invoice_id: extras.invoice_id || 1,
    facility_id: FACILITY,
    invoice_ref: ref,
    type: "sales",
    amount: extras.amount == null ? 62500 : extras.amount,
  });
  committed.workflows.push({
    id: extras.workflow_id || 6117,
    facility_id: FACILITY,
    sale_code: ref,
    amount: extras.amount == null ? "62500.00" : extras.amount,
    status: extras.status || "awaiting_cashier_confirm",
    payment_type: extras.payment_type || "card",
    history: [],
    hold_overnight: false,
    notes: null,
    updated_by: null,
    assigned_cashier_id: null,
    assigned_cashier_name: null,
  });
  committed.fulfillments.push({
    id: 90,
    facility_id: FACILITY,
    sale_code: ref,
  });
  committed.fulfillmentLines.push({ id: 1, fulfillment_id: 90 });
  committed.fulfillmentLines.push({ id: 2, fulfillment_id: 91 });
  committed.notifications.push({
    id: 1,
    facility_id: FACILITY,
    entity_type: "invoice",
    entity_id: ref,
  });
  committed.notifications.push({
    id: 2,
    facility_id: FACILITY,
    entity_type: "invoice",
    entity_id: "INV-OTHER",
  });
  committed.ledger.push({
    id: 1,
    facility_id: FACILITY,
    reference_number: ref,
  });
  committed.storeEntries.push({
    id: 1,
    facilityId: FACILITY,
    reference_number: ref,
  });
  committed.customerEntries.push({
    id: 1,
    facilityId: FACILITY,
    receiptNo: ref,
    link_id: null,
  });
}

test("deleting a sales invoice removes the workflow, packs, and notifications in the same commit", async () => {
  resetStore();
  seedSale("INV-7253");
  const res = resCapture();

  await deleteInvoiceWithLedger(
    { body: { facilityId: FACILITY, invoiceRef: "INV-7253" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.result.deleted_workflows, 1);
  assert.equal(res.body.result.deleted_fulfillments, 1);
  assert.equal(res.body.result.deleted_notifications, 1);
  assert.equal(committed.invoices.length, 0);
  assert.equal(committed.workflows.length, 0);
  assert.equal(committed.fulfillments.length, 0);
  assert.equal(
    committed.fulfillmentLines.filter((line) => line.fulfillment_id === 90)
      .length,
    0,
  );
  assert.equal(committed.fulfillmentLines.length, 1);
  assert.equal(committed.ledger.length, 0);
  assert.equal(committed.storeEntries.length, 0);
  assert.equal(committed.customerEntries.length, 0);
  assert.deepEqual(
    committed.notifications.map((row) => row.entity_id),
    ["INV-OTHER"],
  );
});

test("a failed workflow delete rolls the invoice delete back", async () => {
  resetStore();
  seedSale("INV-7072");
  failWorkflowDestroy = true;
  const res = resCapture();

  await deleteInvoiceWithLedger(
    { body: { facilityId: FACILITY, invoiceRef: "INV-7072" } },
    res,
  );

  assert.equal(res.statusCode, 500);
  assert.equal(committed.invoices.length, 1);
  assert.equal(committed.workflows.length, 1);
  assert.equal(committed.notifications.length, 2);
  assert.equal(committed.ledger.length, 1);
});

test("a purchase delete does not remove a sales workflow", async () => {
  resetStore();
  committed.invoices.push({
    invoice_id: 3,
    facility_id: FACILITY,
    invoice_ref: "PINV-10",
    type: "purchase",
  });
  committed.workflows.push({
    id: 4,
    facility_id: FACILITY,
    sale_code: "PINV-10",
    amount: "100.00",
    status: "submitted",
    history: [],
  });
  committed.supplierEntries.push({
    id: 1,
    facilityId: FACILITY,
    receiptNo: "PINV-10",
    link_id: null,
  });
  const res = resCapture();

  await deleteInvoiceWithLedger(
    { body: { facilityId: FACILITY, invoiceRef: "PINV-10" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.result.deleted_workflows, 0);
  assert.equal(committed.workflows.length, 1);
  assert.equal(committed.invoices.length, 0);
  assert.equal(committed.supplierEntries.length, 0);
});

test("moving a positive-amount sale forward is refused when the invoice row is gone", async () => {
  resetStore();
  seedSale("INV-7072", { status: "invoice_separation", amount: "62500.00" });
  committed.invoices = [];
  const res = resCapture();

  await advanceSaleWorkflow(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-7072",
        action: "hold_overnight",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /not on the invoice list/);
  assert.equal(committed.workflows[0].hold_overnight, false);
  assert.equal(ledgerWrites.length, 0);
});

test("a zero-amount pro-bono sale can still move without an invoice row", async () => {
  resetStore();
  seedSale("INV-FREE", { amount: "0.00", status: "submitted" });
  committed.invoices = [];
  const res = resCapture();

  await advanceSaleWorkflow(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-FREE",
        action: "hold_overnight",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(committed.workflows[0].hold_overnight, true);
});

test("a sale that still has its invoice can move forward", async () => {
  resetStore();
  seedSale("INV-7254", { amount: 12500, status: "submitted" });
  const res = resCapture();

  await advanceSaleWorkflow(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-7254",
        action: "hold_overnight",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(committed.workflows[0].hold_overnight, true);
});

test("cashier collection is refused when the invoice row is gone, before any receipt is posted", async () => {
  resetStore();
  seedSale("INV-7072", {
    status: "awaiting_cashier_confirm",
    payment_type: "card",
    amount: "57500.00",
  });
  committed.invoices = [];
  const res = resCapture();

  await cashierConfirmPayment(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-7072",
        payment_splits: [{ mode: "card", amount: 57500 }],
      },
    },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /INV-7072/);
  assert.match(res.body.message, /not on the invoice list/);
  assert.equal(ledgerWrites.length, 0);
  assert.equal(committed.customerEntries.length, 1);
  assert.equal(committed.ledger.length, 1);
});

test("cashier collection still reaches payment checks when the invoice row exists", async () => {
  resetStore();
  seedSale("INV-7254", {
    status: "awaiting_cashier_confirm",
    payment_type: "card",
    amount: "12500.00",
  });
  const res = resCapture();

  await cashierConfirmPayment(
    {
      body: {
        facilityId: FACILITY,
        saleCode: "INV-7254",
        payment_splits: [],
      },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /Provide payment amounts/);
  assert.equal(ledgerWrites.length, 0);
});

test("a new sale writes the workflow before the invoice transaction commits", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../controller/transactions.js"),
    "utf8",
  );
  const start = source.indexOf("Workflow is part of the same save");
  const commitAt = source.indexOf("await t.commit()", start);
  assert.ok(start > 0);
  assert.ok(commitAt > start);
  const slice = source.slice(start, commitAt);
  assert.match(slice, /createSaleWorkflowRecord\(/);
  assert.match(slice, /\},\s*t,\s*\)/);
  assert.equal(source.includes("Sale workflow create skipped"), false);
});
