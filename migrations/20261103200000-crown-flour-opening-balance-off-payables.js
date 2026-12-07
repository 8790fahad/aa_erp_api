"use strict";

/**
 * Crown Flour Mills (SUP-810) opening balance OB-203 was an advance
 * (debit on Advance To Supplier). When that advance was moved to goods
 * in transit on GIT-29, the credit was posted to Trade Creditors instead
 * of clearing the advance. The creditors report then showed ₦31,167,327 Cr
 * with no purchase bill behind it.
 *
 * Move that credit back onto Advance To Supplier. Goods in transit,
 * PB-3299, and the ₦22,000,000 pasta deposit stay as they are.
 * Safe to run more than once.
 */

const SUPPLIER = "SUP-810";
const REFERENCE = "GIT-29";
const AMOUNT = 31167327;
const PAYABLE_ACCOUNT = "900201";
const ADVANCE_ACCOUNT = "112102";

module.exports = {
  async up(queryInterface) {
    const sequelize = queryInterface.sequelize;
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(
        `
        UPDATE general_ledger
        SET account_code = :advanceAccount,
            account_subhead = '112000',
            account_description = 'Advance To Suplier',
            type = 'accrued'
        WHERE transaction_ref = :supplier
          AND reference_number = :reference
          AND account_code = :payableAccount
          AND LOWER(COALESCE(type, '')) = 'payable'
          AND ROUND(cr, 2) = :amount
          AND ROUND(dr, 2) = 0
        `,
        {
          replacements: {
            supplier: SUPPLIER,
            reference: REFERENCE,
            payableAccount: PAYABLE_ACCOUNT,
            advanceAccount: ADVANCE_ACCOUNT,
            amount: AMOUNT,
          },
          transaction,
        },
      );
    });
  },

  async down(queryInterface) {
    const sequelize = queryInterface.sequelize;
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(
        `
        UPDATE general_ledger
        SET account_code = :payableAccount,
            account_subhead = '0',
            account_description = 'Trade Creditors (Accounts Payable)',
            type = 'payable'
        WHERE transaction_ref = :supplier
          AND reference_number = :reference
          AND account_code = :advanceAccount
          AND LOWER(COALESCE(type, '')) = 'accrued'
          AND ROUND(cr, 2) = :amount
          AND ROUND(dr, 2) = 0
          AND transaction_description LIKE 'Move deposit to goods in transit%'
        `,
        {
          replacements: {
            supplier: SUPPLIER,
            reference: REFERENCE,
            payableAccount: PAYABLE_ACCOUNT,
            advanceAccount: ADVANCE_ACCOUNT,
            amount: AMOUNT,
          },
          transaction,
        },
      );
    });
  },
};
