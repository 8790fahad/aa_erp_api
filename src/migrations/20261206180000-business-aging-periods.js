"use strict";

/**
 * Production deploy runs migrations/ (repo root), not this folder.
 * Keep in sync with migrations/20261206180000-business-aging-periods.js
 */
module.exports = require("../../migrations/20261206180000-business-aging-periods");
