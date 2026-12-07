"use strict";

async function indexNames(queryInterface, table) {
  const [rows] = await queryInterface.sequelize.query(
    `SHOW INDEX FROM \`${table}\``,
  );
  return new Set((rows || []).map((r) => String(r.Key_name || "")));
}

async function addIndex(queryInterface, table, name, columns) {
  const names = await indexNames(queryInterface, table);
  if (names.has(name)) return;
  await queryInterface.sequelize.query(
    `ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${columns})`,
  );
}

module.exports = {
  async up(queryInterface) {
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_date",
      "facility_id, transaction_date",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_code_date",
      "facility_id, account_code, transaction_date",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_type",
      "facility_id, type",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_ref",
      "facility_id, reference_number",
    );
    await addIndex(
      queryInterface,
      "invoices",
      "invoices_facility_date",
      "facility_id, transaction_date, invoice_id",
    );
    await addIndex(
      queryInterface,
      "invoices",
      "invoices_facility_type",
      "facility_id, type",
    );
    await addIndex(
      queryInterface,
      "sales",
      "sales_status_date",
      "status, saleDate",
    );
    await addIndex(
      queryInterface,
      "sales",
      "sales_productId",
      "productId",
    );
    await addIndex(
      queryInterface,
      "customers",
      "customers_facility_no",
      "facilityId, customerNo",
    );
    await addIndex(
      queryInterface,
      "general_ledger",
      "gl_facility_bank",
      "facility_id, bank_account_id",
    );
  },

  async down(queryInterface) {
    const drops = [
      ["general_ledger", "gl_facility_date"],
      ["general_ledger", "gl_facility_code_date"],
      ["general_ledger", "gl_facility_type"],
      ["general_ledger", "gl_facility_ref"],
      ["invoices", "invoices_facility_date"],
      ["invoices", "invoices_facility_type"],
      ["sales", "sales_status_date"],
      ["sales", "sales_productId"],
      ["customers", "customers_facility_no"],
      ["general_ledger", "gl_facility_bank"],
    ];
    for (const [table, name] of drops) {
      const names = await indexNames(queryInterface, table);
      if (!names.has(name)) continue;
      await queryInterface.sequelize.query(
        `ALTER TABLE \`${table}\` DROP INDEX \`${name}\``,
      );
    }
  },
};
