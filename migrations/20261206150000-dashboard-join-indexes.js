"use strict";

const {
  up: addDashboardIndexes,
  down: dropDashboardIndexes,
} = require("./20261206143000-dashboard-gl-indexes");

// Idempotent: only the indexes that 20261206143000 did not yet apply
// on databases that already ran that file.
module.exports = {
  async up(queryInterface) {
    await addDashboardIndexes(queryInterface);
  },
  async down(queryInterface) {
    await dropDashboardIndexes(queryInterface);
  },
};
