"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const FACILITY = "fac-1";
const SUPPLIER = "SUP-363";

const committed = {
  entries: [],
  ledger: [],
  documents: [],
};
let failDestroy = false;
const copies = new WeakMap();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function resetStore() {
  committed.entries = [];
  committed.ledger = [];
  committed.documents = [];
  failDestroy = false;
}

function view(transaction) {
  if (!transaction) return committed;
  if (!copies.has(transaction)) copies.set(transaction, clone(committed));
  return copies.get(transaction);
}

function makeTx() {
  const tx = {
    async commit() {
      const next = clone(view(tx));
      committed.entries = next.entries;
      committed.ledger = next.ledger;
      committed.documents = next.documents;
      copies.delete(tx);
    },
    async rollback() {
      copies.delete(tx);
    },
  };
  copies.set(tx, clone(committed));
  return tx;
}

function matchWhere(row, where) {
  if (!where) return true;
  for (const key of Object.keys(where)) {
    const expected = where[key];
    if (Array.isArray(expected)) {
      if (!expected.includes(row[key])) return false;
      continue;
    }
    if (row[key] !== expected) return false;
  }
  return true;
}

function accruedNet(supplierNo) {
  return view(null).ledger
    .filter((line) => {
      const ref = String(line.transaction_ref || "");
      const type = String(line.type || "").toLowerCase();
      return (
        (ref === supplierNo || ref.startsWith(`${supplierNo}-`)) &&
        (type === "accrued" || type === "advance")
      );
    })
    .reduce((sum, line) => sum + (Number(line.dr) || 0) - (Number(line.cr) || 0), 0);
}

const db = {
  sequelize: {
    QueryTypes: { SELECT: "SELECT" },
    async transaction(work) {
      const tx = makeTx();
      try {
        const result = await work(tx);
        await tx.commit();
        return result;
      } catch (error) {
        await tx.rollback();
        throw error;
      }
    },
    async query(sql, options) {
      const text = String(sql);
      const tx = options && options.transaction;
      if (text.includes("DELETE FROM payment_documents")) {
        const list = view(tx).documents;
        const receiptNo = options.replacements.receiptNo;
        const kept = list.filter((row) => row.reference_number !== receiptNo);
        list.length = 0;
        list.push(...kept);
        return [];
      }
      if (text.includes("INTERVAL 30 SECOND")) {
        const { facilityId, supplierNo, receiptNo, createdAt } = options.replacements;
        const stamp = String(createdAt || "").includes("T")
          ? createdAt
          : `${String(createdAt).replace(" ", "T")}Z`;
        const at = new Date(stamp).getTime();
        return view(tx).ledger.filter((line) => {
          const type = String(line.type || "").toLowerCase();
          const when = new Date(line.created_at).getTime();
          return (
            line.facility_id === facilityId &&
            type === "payment" &&
            line.transaction_ref === supplierNo &&
            line.reference_number &&
            line.reference_number !== receiptNo &&
            Math.abs(when - at) <= 30000
          );
        });
      }
      if (text.includes("open_on_advance")) {
        return [{ open_on_advance: 0 }];
      }
      if (text.includes("available_advance")) {
        return [{ available_advance: accruedNet(options.replacements.supplierNo) }];
      }
      return [];
    },
  },
  SupplierEntry: {
    async findAll(options) {
      return view(options && options.transaction).entries.filter((row) =>
        matchWhere(row, options && options.where),
      );
    },
    async destroy(options) {
      if (failDestroy) throw new Error("supplier entry delete failed");
      const list = view(options.transaction).entries;
      const kept = list.filter((row) => !matchWhere(row, options.where));
      const removed = list.length - kept.length;
      list.length = 0;
      list.push(...kept);
      return removed;
    },
  },
  GeneralLedger: {
    async findAll(options) {
      return view(options && options.transaction).ledger.filter((row) =>
        matchWhere(row, options && options.where),
      );
    },
    async destroy(options) {
      const list = view(options.transaction).ledger;
      const kept = list.filter((row) => !matchWhere(row, options.where));
      const removed = list.length - kept.length;
      list.length = 0;
      list.push(...kept);
      return removed;
    },
  },
};

const modelsPath = require.resolve("../models");
const fakeModels = new Module(modelsPath);
fakeModels.filename = modelsPath;
fakeModels.loaded = true;
fakeModels.exports = db;
require.cache[modelsPath] = fakeModels;

const { deleteSupplierPayment } = require("../controller/supplierAdvancePayment");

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

function seedPaidBill() {
  const at = "2026-11-26T10:00:00.000Z";
  committed.entries.push({
    entry_id: 1,
    facilityId: FACILITY,
    receiptNo: "SAP-1296",
    supplier_number: SUPPLIER,
    cost: 33000,
    description: "Payment MUSA KURNA",
    created_at: at,
    transaction_date: at,
  });
  committed.ledger.push({
    transaction_id: 10,
    facility_id: FACILITY,
    reference_number: "SAP-1296",
    type: "bank",
    dr: 0,
    cr: 33000,
    transaction_ref: "",
    created_at: at,
  });
  committed.ledger.push({
    transaction_id: 11,
    facility_id: FACILITY,
    reference_number: "BILL-88",
    type: "payment",
    dr: 33000,
    cr: 0,
    transaction_ref: SUPPLIER,
    created_at: at,
  });
  committed.ledger.push({
    transaction_id: 12,
    facility_id: FACILITY,
    reference_number: "BILL-88",
    type: "payment",
    dr: 5000,
    cr: 0,
    transaction_ref: "SUP-OTHER",
    created_at: at,
  });
  committed.documents.push({
    id: 1,
    reference_number: "SAP-1296",
    facilityId: FACILITY,
  });
}

test("deleting a pay-bills payment removes the receipt, the cash line, and the bill it paid", async () => {
  resetStore();
  seedPaidBill();
  const res = resCapture();

  await deleteSupplierPayment(
    {
      body: { facilityId: FACILITY, userId: "USER-77", receipt_no: "SAP-1296" },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(committed.entries.length, 0);
  assert.equal(committed.documents.length, 0);
  assert.deepEqual(
    committed.ledger.map((line) => line.transaction_id),
    [12],
  );
});

test("a payment that left vendor advance is kept when that advance is already used", async () => {
  resetStore();
  const at = "2026-11-26T11:00:00.000Z";
  committed.entries.push({
    entry_id: 2,
    facilityId: FACILITY,
    receiptNo: "SAP-1290",
    supplier_number: SUPPLIER,
    cost: 8000,
    created_at: at,
  });
  committed.ledger.push(
    {
      transaction_id: 20,
      facility_id: FACILITY,
      reference_number: "SAP-1290",
      type: "bank",
      dr: 0,
      cr: 8000,
      transaction_ref: "",
      created_at: at,
    },
    {
      transaction_id: 21,
      facility_id: FACILITY,
      reference_number: "SAP-1290",
      type: "accrued",
      dr: 8000,
      cr: 0,
      transaction_ref: SUPPLIER,
      created_at: at,
    },
    {
      transaction_id: 22,
      facility_id: FACILITY,
      reference_number: "SAD-15",
      type: "accrued",
      dr: 0,
      cr: 8000,
      transaction_ref: SUPPLIER,
      created_at: "2026-11-26T12:00:00.000Z",
    },
  );
  const res = resCapture();

  await deleteSupplierPayment(
    {
      body: { facilityId: FACILITY, userId: "USER-77", receipt_no: "SAP-1290" },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /already used/);
  assert.equal(committed.entries.length, 1);
  assert.equal(committed.ledger.length, 3);
});

test("unused vendor advance on a pay-bills payment can be deleted", async () => {
  resetStore();
  const at = "2026-11-26T11:00:00.000Z";
  committed.entries.push({
    entry_id: 3,
    facilityId: FACILITY,
    receiptNo: "SAP-1291",
    supplier_number: SUPPLIER,
    cost: 2000,
    created_at: at,
  });
  committed.ledger.push(
    {
      transaction_id: 30,
      facility_id: FACILITY,
      reference_number: "SAP-1291",
      type: "bank",
      dr: 0,
      cr: 2000,
      transaction_ref: "",
      created_at: at,
    },
    {
      transaction_id: 31,
      facility_id: FACILITY,
      reference_number: "SAP-1291",
      type: "accrued",
      dr: 2000,
      cr: 0,
      transaction_ref: SUPPLIER,
      created_at: at,
    },
  );
  const res = resCapture();

  await deleteSupplierPayment(
    {
      body: { facilityId: FACILITY, userId: "USER-77", receipt_no: "SAP-1291" },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(committed.entries.length, 0);
  assert.equal(committed.ledger.length, 0);
});

test("a failed delete does not remove the payment", async () => {
  resetStore();
  seedPaidBill();
  failDestroy = true;
  const res = resCapture();

  await deleteSupplierPayment(
    {
      body: { facilityId: FACILITY, userId: "USER-77", receipt_no: "SAP-1296" },
    },
    res,
  );

  assert.equal(res.statusCode, 500);
  assert.equal(committed.entries.length, 1);
  assert.equal(committed.ledger.length, 3);
  assert.equal(committed.documents.length, 1);
});

test("only an SAP payment can be deleted from Pay Bills", async () => {
  resetStore();
  const res = resCapture();
  await deleteSupplierPayment(
    {
      body: { facilityId: FACILITY, userId: "USER-77", receipt_no: "SAD-9" },
    },
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /SAP-/);
});
