"use strict";

/**
 * Allocate unapplied AD-514 receivable credit for MUSA ANCHAU (CUS-2050)
 * onto outstanding sales invoices, oldest first (FIFO).
 *
 * - Bank leg on AD-514 is unchanged.
 * - Customer net A/R is unchanged (credit already sat on the customer).
 * - Idempotent: no-ops when AD-514 has no remaining receivable credit.
 */

const FACILITY_ID = "094c6e1e-dd07-48c4-a344-6e9d58cd7861";
const CUSTOMER_NO = "CUS-2050";
const RECEIPT = "AD-514";

async function tableExists(queryInterface, table) {
  const tables = await queryInterface.showAllTables();
  return tables
    .map((t) => (typeof t === "string" ? t : String(t.tableName || t)).toLowerCase())
    .includes(String(table).toLowerCase());
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

module.exports = {
  async up(queryInterface) {
    const seq = queryInterface.sequelize;
    if (!(await tableExists(queryInterface, "general_ledger"))) return;
    if (!(await tableExists(queryInterface, "invoices"))) return;

    const creditRows = await seq.query(
      `SELECT ROUND(SUM(cr - dr), 2) AS unallocated
       FROM general_ledger
       WHERE facility_id = :facilityId
         AND reference_number = :receipt
         AND type IN ('receivable', 'recevable')`,
      {
        replacements: { facilityId: FACILITY_ID, receipt: RECEIPT },
        type: seq.QueryTypes.SELECT,
      },
    );
    let pool = round2(Math.max(0, parseFloat(creditRows[0]?.unallocated || 0)));
    if (pool < 0.05) return;

    const metaRows = await seq.query(
      `SELECT account_code, account_subhead,
              IFNULL(account_description, 'Accounts Receivable') AS account_description,
              IFNULL(payee, 'MUSA ANCHAU') AS payee,
              IFNULL(created_by, 'USER-73') AS created_by,
              transaction_date
       FROM general_ledger
       WHERE facility_id = :facilityId
         AND reference_number = :receipt
         AND type IN ('receivable', 'recevable')
         AND cr > 0
       ORDER BY transaction_id
       LIMIT 1`,
      {
        replacements: { facilityId: FACILITY_ID, receipt: RECEIPT },
        type: seq.QueryTypes.SELECT,
      },
    );
    const meta = metaRows[0];
    if (!meta?.account_code) return;

    const openInvoices = await seq.query(
      `SELECT i.invoice_ref,
              ROUND(
                SUM(
                  CASE
                    WHEN gl.type IN ('receivable', 'recevable') THEN gl.dr - gl.cr
                    ELSE 0
                  END
                ),
                2
              ) AS ar_due
       FROM invoices i
       LEFT JOIN general_ledger gl
         ON gl.facility_id = i.facility_id
        AND gl.reference_number = i.invoice_ref
        AND gl.type IN ('receivable', 'recevable')
       WHERE i.facility_id = :facilityId
         AND i.type = 'sales'
         AND i.ref_number = :customerNo
         AND i.invoice_ref REGEXP '^INV-[0-9]+$'
       GROUP BY i.invoice_ref, i.transaction_date
       HAVING ABS(
         SUM(
           CASE
             WHEN gl.type IN ('receivable', 'recevable') THEN gl.dr - gl.cr
             ELSE 0
           END
         )
       ) >= 0.05
       ORDER BY i.transaction_date ASC, i.invoice_ref ASC`,
      {
        replacements: { facilityId: FACILITY_ID, customerNo: CUSTOMER_NO },
        type: seq.QueryTypes.SELECT,
      },
    );

    const hasCustomerEntries = await tableExists(queryInterface, "customer_entries");

    for (const inv of openInvoices) {
      if (pool < 0.05) break;
      const due = round2(Math.max(0, parseFloat(inv.ar_due || 0)));
      if (due < 0.05) continue;
      const applyAmt = round2(Math.min(pool, due));
      if (applyAmt < 0.05) continue;

      const invoiceRef = String(inv.invoice_ref || "").trim();
      if (!invoiceRef) continue;

      await seq.query(
        `INSERT INTO general_ledger (
           transaction_date, account_code, account_subhead, dr, cr,
           account_description, transaction_description, reference_number,
           purpose_of_payment, payee, created_by, facility_id, status, type,
           transaction_ref, created_at, updated_at
         ) VALUES (
           :txDate, :acct, :sub, :applyAmt, 0,
           :acctDesc,
           :descrOff,
           :receipt,
           :purpose,
           :payee, :createdBy, :facilityId, 'posted', 'receivable',
           :customerNo, NOW(), NOW()
         )`,
        {
          replacements: {
            txDate: meta.transaction_date,
            acct: meta.account_code,
            sub: meta.account_subhead,
            applyAmt,
            acctDesc: meta.account_description,
            descrOff: `Reallocate ${RECEIPT} receivable credit onto ${invoiceRef} — ${meta.payee}`,
            receipt: RECEIPT,
            purpose: `Allocate ${RECEIPT} to ${invoiceRef}`,
            payee: meta.payee,
            createdBy: meta.created_by,
            facilityId: FACILITY_ID,
            customerNo: CUSTOMER_NO,
          },
        },
      );

      await seq.query(
        `INSERT INTO general_ledger (
           transaction_date, account_code, account_subhead, dr, cr,
           account_description, transaction_description, reference_number,
           purpose_of_payment, payee, created_by, facility_id, status, type,
           transaction_ref, created_at, updated_at
         ) VALUES (
           :txDate, :acct, :sub, 0, :applyAmt,
           :acctDesc,
           :descrOn,
           :invoiceRef,
           :purpose,
           :payee, :createdBy, :facilityId, 'posted', 'receivable',
           :customerNo, NOW(), NOW()
         )`,
        {
          replacements: {
            txDate: meta.transaction_date,
            acct: meta.account_code,
            sub: meta.account_subhead,
            applyAmt,
            acctDesc: meta.account_description,
            descrOn: `${RECEIPT} balance payment applied — ${invoiceRef} — ${meta.payee}`,
            invoiceRef,
            purpose: `Allocate ${RECEIPT} to ${invoiceRef}`,
            payee: meta.payee,
            createdBy: meta.created_by,
            facilityId: FACILITY_ID,
            customerNo: CUSTOMER_NO,
          },
        },
      );

      if (hasCustomerEntries) {
        await seq.query(
          `INSERT INTO customer_entries (
             customerNo, description, qty_in, qty_out, cost,
             facilityId, mode_of_payment, link_id, type, receiptNo,
             bank_account_id, created_by, created_at
           ) VALUES (
             :customerNo,
             :description,
             0, 0, :applyAmt,
             :facilityId, 'BANK TRANSFER', :invoiceRef, 'deposit', :receipt,
             NULL, :createdBy, NOW()
           )`,
          {
            replacements: {
              customerNo: CUSTOMER_NO,
              description: `${RECEIPT} allocated to ${invoiceRef}`,
              applyAmt,
              facilityId: FACILITY_ID,
              invoiceRef,
              receipt: RECEIPT,
              createdBy: meta.created_by,
            },
          },
        );
      }

      pool = round2(pool - applyAmt);
    }
  },

  async down() {
    // Allocation is a ledger data fix; not reversed automatically.
  },
};
