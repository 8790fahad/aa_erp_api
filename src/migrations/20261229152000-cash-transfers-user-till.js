"use strict";

/** User-to-user till custody on cash_transfers. No GL posting. */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable("cash_transfers").catch(() => null);
    if (!table) return;

    if (!table.from_user_id) {
      await queryInterface.addColumn("cash_transfers", "from_user_id", {
        type: Sequelize.STRING(100),
        allowNull: true,
        comment: "Sender user id for user_till_transfer",
      });
    }
    if (!table.to_user_id) {
      await queryInterface.addColumn("cash_transfers", "to_user_id", {
        type: Sequelize.STRING(100),
        allowNull: true,
        comment: "Receiver user id for user_till_transfer",
      });
    }

    try {
      await queryInterface.addIndex("cash_transfers", ["from_user_id"], {
        name: "cash_transfers_from_user_id",
      });
    } catch (_) {
      // index may already exist
    }
    try {
      await queryInterface.addIndex("cash_transfers", ["to_user_id"], {
        name: "cash_transfers_to_user_id",
      });
    } catch (_) {
      // index may already exist
    }
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable("cash_transfers").catch(() => null);
    if (!table) return;
    try {
      await queryInterface.removeIndex("cash_transfers", "cash_transfers_from_user_id");
    } catch (_) {}
    try {
      await queryInterface.removeIndex("cash_transfers", "cash_transfers_to_user_id");
    } catch (_) {}
    if (table.to_user_id) {
      await queryInterface.removeColumn("cash_transfers", "to_user_id");
    }
    if (table.from_user_id) {
      await queryInterface.removeColumn("cash_transfers", "from_user_id");
    }
  },
};
