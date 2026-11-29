"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const queryCalls = [];

const db = {
  sequelize: {
    QueryTypes: { SELECT: "SELECT" },
    async query(sql, options) {
      queryCalls.push({ sql, options });
      return [{ sku: "P028", item_name: "Bas Sugar(50kg)", balance: 1 }];
    },
  },
};

const modelsPath = require.resolve("../models");
const fakeModels = new Module(modelsPath);
fakeModels.filename = modelsPath;
fakeModels.loaded = true;
fakeModels.exports = db;
require.cache[modelsPath] = fakeModels;

delete require.cache[require.resolve("../services/sellableStock")];
const { listReadyForSales } = require("../services/sellableStock");

test("short product search does not hit the database", async () => {
  queryCalls.length = 0;
  const one = await listReadyForSales({
    facilityId: "fac-1",
    search: "I",
    limit: 30,
  });
  const two = await listReadyForSales({
    facilityId: "fac-1",
    search: "su",
    limit: 30,
  });
  assert.deepEqual(one, []);
  assert.deepEqual(two, []);
  assert.equal(queryCalls.length, 0);
});

test("search of 3+ characters queries with indexed joins and no CONVERT", async () => {
  queryCalls.length = 0;
  const rows = await listReadyForSales({
    facilityId: "fac-1",
    search: "sug",
    limit: 30,
  });
  assert.equal(queryCalls.length, 1);
  assert.equal(rows.length, 1);
  const sql = queryCalls[0].sql;
  assert.match(sql, /se\.product_id = p\.sku/);
  assert.match(sql, /branch_name_norm/);
  assert.doesNotMatch(sql, /CONVERT\(/);
  assert.doesNotMatch(sql, /ROW_NUMBER\(/);
  assert.equal(queryCalls[0].options.replacements.prefix, "sug%");
});

test("identical in-flight picker searches share one query", async () => {
  queryCalls.length = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  db.sequelize.query = async (sql, options) => {
    queryCalls.push({ sql, options });
    await gate;
    return [{ sku: "P028" }];
  };

  const a = listReadyForSales({
    facilityId: "fac-2",
    search: "bas",
    limit: 30,
  });
  const b = listReadyForSales({
    facilityId: "fac-2",
    search: "bas",
    limit: 30,
  });
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(queryCalls.length, 1);
  assert.equal(ra, rb);
});
