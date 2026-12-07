"use strict";

const THIS_BUSINESS_ID = "094c6e1e-dd07-48c4-a344-6e9d58cd7861";

async function tableExists(queryInterface, table) {
  const tables = await queryInterface.showAllTables();
  return tables
    .map((t) => (typeof t === "string" ? t : String(t.tableName || t)).toLowerCase())
    .includes(String(table).toLowerCase());
}

module.exports = {
  async up(queryInterface) {
    if (!(await tableExists(queryInterface, "business"))) return;

    await queryInterface.sequelize.query(
      `UPDATE business
       SET inv_ev_m = 'Weighted Average Cost'
       WHERE inv_ev_m = 'Batch by Batch'
          OR id = :facilityId`,
      { replacements: { facilityId: THIS_BUSINESS_ID } },
    );

    await queryInterface.sequelize.query(
      `ALTER TABLE business
       MODIFY inv_ev_m ENUM('Weighted Average Cost', 'LIFO', 'FIFO')
       NOT NULL DEFAULT 'Weighted Average Cost'`,
    );
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, "business"))) return;
    await queryInterface.sequelize.query(
      `ALTER TABLE business
       MODIFY inv_ev_m ENUM('Weighted Average Cost', 'LIFO', 'FIFO', 'Batch by Batch')
       NOT NULL DEFAULT 'Weighted Average Cost'`,
    );
  },
};
