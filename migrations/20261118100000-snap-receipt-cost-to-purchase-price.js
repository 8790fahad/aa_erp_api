"use strict";

/**
 * Do not copy the product cost onto the receipt. Each batch keeps its own
 * cost. Only kobo on the same naira is rounded (8,700.11 → 8,700).
 * Sale lines (qty out only) stay as posted. Safe to run more than once.
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      UPDATE store_entries
      SET cost_price = ROUND(cost_price, 0)
      WHERE qty_in > 0
        AND cost_price > 0
        AND ABS(cost_price - ROUND(cost_price, 0)) > 0.001
        AND ABS(cost_price - ROUND(cost_price, 0)) < 0.5
    `);
  },

  async down() {},
};
