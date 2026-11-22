"use strict";

/**
 * Keep each receipt on its own batch cost. 8,000 is not rewritten to 8,200,
 * and 12,224.57 is not rewritten to 12,300.
 * Only kobo on the same naira is rounded: 8,700.11 becomes 8,700.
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
