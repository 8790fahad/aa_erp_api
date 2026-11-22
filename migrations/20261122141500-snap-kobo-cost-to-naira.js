"use strict";

/**
 * Do not lift a batch onto a round hundred or the product card.
 * 7,998.43 stays 7,998. It does not become 8,000 or 8,200.
 * Only kobo on the same naira is rounded. Safe to run more than once.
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
