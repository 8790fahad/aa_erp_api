"use strict";

/**
 * Production deploy runs migrations/ (repo root), not this folder.
 * Keep in sync with migrations/20261129120000-store-product-cost-corrections.js
 */
module.exports = require("../../migrations/20261129120000-store-product-cost-corrections");
