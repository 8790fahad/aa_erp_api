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
      if (String(sql).includes("FROM products")) {
        return [
          {
            sku: "P010",
            name: "BUA Rice India",
            selling_price: 57000,
            facility_id: "fac-1",
            unit_of_measure: "Bag",
            category: "Rice",
          },
        ];
      }
      return [
        {
          sku: "P010",
          branchId: 7,
          balance: 12,
          location_name: "GIDAN BANKI",
        },
      ];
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

test("search of 3+ characters finds products by name then attaches stock", async () => {
  queryCalls.length = 0;
  const rows = await listReadyForSales({
    facilityId: "fac-1",
    search: "rice",
    limit: 30,
  });
  assert.equal(queryCalls.length, 2);
  assert.match(queryCalls[0].sql, /FROM products p/);
  assert.match(queryCalls[0].sql, /p\.name LIKE :like/);
  assert.doesNotMatch(queryCalls[0].sql, /CONVERT\(p\.(sku|name)/);
  assert.equal(queryCalls[0].options.replacements.like, "%rice%");
  assert.match(queryCalls[1].sql, /se\.product_id IN \(:skus\)/);
  assert.match(queryCalls[1].sql, /se\.facilityId = :facilityId/);
  assert.doesNotMatch(queryCalls[1].sql, /CONVERT\(se\./);
  assert.match(
    queryCalls[1].sql,
    /CONVERT\(b\.facilityId USING utf8mb4\) COLLATE utf8mb4_general_ci = se\.facilityId/,
  );
  assert.doesNotMatch(queryCalls[1].sql, /branch_name_norm/);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item_name, "BUA Rice India");
  assert.equal(rows[0].sku, "P010");
  assert.equal(rows[0].balance, 12);
});

test("identical in-flight picker searches share one query", async () => {
  queryCalls.length = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const orig = db.sequelize.query.bind(db.sequelize);
  db.sequelize.query = async (sql, options) => {
    queryCalls.push({ sql, options });
    await gate;
    return orig(sql, options);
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
  assert.equal(ra, rb);
  assert.ok(queryCalls.length >= 2);
  db.sequelize.query = orig;
});
