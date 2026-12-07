"use strict";

/** Facility-level AR/AP aging day cutoffs, e.g. [30,60,90] → Current, 1–30, 31–60, 61–90, 90+. */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface
      .describeTable("business")
      .catch(() => null);
    if (!table) return;
    if (table.aging_periods) return;

    await queryInterface.addColumn("business", "aging_periods", {
      type: Sequelize.STRING(255),
      allowNull: true,
      defaultValue: "[30,60,90]",
      comment:
        "JSON array of overdue day cutoffs for AR/AP aging, e.g. [30,60,90]",
    });
  },

  async down(queryInterface) {
    const table = await queryInterface
      .describeTable("business")
      .catch(() => null);
    if (!table || !table.aging_periods) return;
    await queryInterface.removeColumn("business", "aging_periods");
  },
};
