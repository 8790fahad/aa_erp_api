"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { snapPurchaseUnitCost } = require("../utils/purchaseUnitCost");

test("VAT-split leftovers snap to the whole-naira purchase price", () => {
  assert.equal(snapPurchaseUnitCost(17695.87, 18000), 18000);
  assert.equal(snapPurchaseUnitCost(17696, 18000), 18000);
  assert.equal(snapPurchaseUnitCost(12224.57, 12300), 12300);
  assert.equal(snapPurchaseUnitCost(12225, 12300), 12300);
  assert.equal(snapPurchaseUnitCost(7998.43, 8000), 8000);
  assert.equal(snapPurchaseUnitCost(7998, 8000), 8000);
  assert.equal(snapPurchaseUnitCost(8700.11, 8700), 8700);
});

test("a different ₦50 price point is left as entered", () => {
  assert.equal(snapPurchaseUnitCost(8000, 8200), 8000);
  assert.equal(snapPurchaseUnitCost(8200, 8000), 8200);
  assert.equal(snapPurchaseUnitCost(7900, 8000), 7900);
  assert.equal(snapPurchaseUnitCost(17500, 18000), 17500);
  assert.equal(snapPurchaseUnitCost(12300, 12550), 12300);
  assert.equal(snapPurchaseUnitCost(12500, 12550), 12500);
  assert.equal(snapPurchaseUnitCost(56750, 57000), 56750);
});

test("costs more than 2% away stay on the receipt", () => {
  assert.equal(snapPurchaseUnitCost(9157, 8700), 9157);
  assert.equal(snapPurchaseUnitCost(8163, 7900), 8163);
  assert.equal(snapPurchaseUnitCost(55000, 57000), 55000);
  assert.equal(snapPurchaseUnitCost(10562, 11000), 10562);
});

test("kobo on the same naira rounds when there is no list price", () => {
  assert.equal(snapPurchaseUnitCost(8700.11, 0), 8700);
  assert.equal(snapPurchaseUnitCost(12224.57, 0), 12225);
  assert.equal(snapPurchaseUnitCost(12300, 0), 12300);
});
