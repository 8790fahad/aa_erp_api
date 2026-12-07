-- =============================================================================
-- PRODUCTION: Allocate AD-514 (NGN 3,500,000) for MUSA ANCHAU (CUS-2050)
-- onto the oldest open sales invoice (INV-3982 on ashiru-ali.com screenshot).
--
-- Effect:
--   - AD-514 receivable credit moves onto INV-3982
--   - INV-3982 amount due goes from 3,500,000 → 0
--   - INV-8641 unchanged
--   - Customer net A/R unchanged (credit was already on the customer)
--   - Available Advance stays 0 (AD-514 was never a deposit)
--
-- Run on the PRODUCTION database (cannot be applied from local laptop if
-- MySQL port is closed). Review the PREVIEW section, then run APPLY.
-- =============================================================================

SET @facility := '094c6e1e-dd07-48c4-a344-6e9d58cd7861';
SET @customer := 'CUS-2050';
SET @receipt := 'AD-514';
SET @invoice := 'INV-3982';
SET @amount := 3500000.00;

-- ---------------------------
-- PREVIEW (safe / read-only)
-- ---------------------------
SELECT 'AD-514 receivable' AS what, ROUND(SUM(cr - dr), 2) AS unallocated_credit
FROM general_ledger
WHERE facility_id = @facility
  AND reference_number = @receipt
  AND type IN ('receivable', 'recevable');

SELECT i.invoice_ref, DATE(i.transaction_date) AS dt,
       ROUND(SUM(CASE WHEN gl.type IN ('receivable','recevable') THEN gl.dr - gl.cr ELSE 0 END), 2) AS ar_due
FROM invoices i
LEFT JOIN general_ledger gl
  ON gl.facility_id = i.facility_id
 AND gl.reference_number = i.invoice_ref
 AND gl.type IN ('receivable', 'recevable')
WHERE i.facility_id = @facility
  AND i.type = 'sales'
  AND i.ref_number = @customer
  AND i.invoice_ref IN (@invoice, 'INV-8641', 'INV-7763')
GROUP BY i.invoice_ref, i.transaction_date
ORDER BY i.transaction_date;

-- Stop here first if AD-514 unallocated_credit is not ~3500000 or INV-3982 ar_due is not ~3500000.
-- Then run the APPLY block below.

-- ---------------------------
-- APPLY
-- ---------------------------
START TRANSACTION;

SELECT account_code, account_subhead, IFNULL(account_description, 'Accounts Receivable'),
       IFNULL(payee, 'MUSA ANCHAU'), IFNULL(created_by, 'USER-73'), transaction_date
INTO @acct, @sub, @acct_desc, @payee, @created_by, @tx_date
FROM general_ledger
WHERE facility_id = @facility
  AND reference_number = @receipt
  AND type IN ('receivable', 'recevable')
  AND cr > 0
ORDER BY transaction_id
LIMIT 1;

-- Guard: only apply if AD-514 still has ~3.5m credit and INV-3982 still has ~3.5m due
SELECT ROUND(SUM(cr - dr), 2) INTO @ad_credit
FROM general_ledger
WHERE facility_id = @facility
  AND reference_number = @receipt
  AND type IN ('receivable', 'recevable');

SELECT ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr - cr ELSE 0 END), 2)
INTO @inv_due
FROM general_ledger
WHERE facility_id = @facility
  AND reference_number = @invoice
  AND type IN ('receivable', 'recevable');

SET @apply := LEAST(IFNULL(@ad_credit, 0), IFNULL(@inv_due, 0), @amount);

SELECT @ad_credit AS ad514_credit, @inv_due AS inv3982_due, @apply AS will_apply;

-- 1) Remove credit from AD-514
INSERT INTO general_ledger (
  transaction_date, account_code, account_subhead, dr, cr,
  account_description, transaction_description, reference_number,
  purpose_of_payment, payee, created_by, facility_id, status, type,
  transaction_ref, created_at, updated_at
)
SELECT
  @tx_date, @acct, @sub, @apply, 0,
  @acct_desc,
  CONCAT('Reallocate ', @receipt, ' receivable credit onto ', @invoice, ' — ', @payee),
  @receipt,
  CONCAT('Allocate ', @receipt, ' to ', @invoice),
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
WHERE IFNULL(@apply, 0) >= 3499999.00;

-- 2) Apply credit onto INV-3982
INSERT INTO general_ledger (
  transaction_date, account_code, account_subhead, dr, cr,
  account_description, transaction_description, reference_number,
  purpose_of_payment, payee, created_by, facility_id, status, type,
  transaction_ref, created_at, updated_at
)
SELECT
  @tx_date, @acct, @sub, 0, @apply,
  @acct_desc,
  CONCAT(@receipt, ' balance payment applied — ', @invoice, ' — ', @payee),
  @invoice,
  CONCAT('Allocate ', @receipt, ' to ', @invoice),
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
WHERE IFNULL(@apply, 0) >= 3499999.00;

INSERT INTO customer_entries (
  customerNo, description, qty_in, qty_out, cost,
  facilityId, mode_of_payment, link_id, type, receiptNo,
  bank_account_id, created_by, created_at
)
SELECT
  @customer,
  CONCAT(@receipt, ' allocated to ', @invoice),
  0, 0, @apply,
  @facility, 'BANK TRANSFER', @invoice, 'deposit', @receipt,
  NULL, @created_by, NOW()
WHERE IFNULL(@apply, 0) >= 3499999.00;

-- Post-check (expect AD-514 ~0, INV-3982 ~0)
SELECT 'AD-514 AR' AS label,
       ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr - cr ELSE 0 END), 2) AS bal
FROM general_ledger
WHERE facility_id = @facility AND reference_number = @receipt
UNION ALL
SELECT 'INV-3982 AR',
       ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr - cr ELSE 0 END), 2)
FROM general_ledger
WHERE facility_id = @facility AND reference_number = @invoice
UNION ALL
SELECT 'INV-8641 AR',
       ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr - cr ELSE 0 END), 2)
FROM general_ledger
WHERE facility_id = @facility AND reference_number = 'INV-8641';

-- If post-check looks right:
COMMIT;
-- If not: ROLLBACK;
