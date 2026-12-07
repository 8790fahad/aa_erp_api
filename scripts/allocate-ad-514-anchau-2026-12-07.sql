-- Allocate unapplied AD-514 (NGN 3,500,000 receivable credit) for MUSA ANCHAU
-- onto outstanding sales invoices, oldest first:
--   INV-3982 (26 Oct) due 1,490,000 → clear
--   INV-7763 (30 Nov) due 3,500,000 → apply remaining 2,010,000
-- Bank leg on AD-514 is left unchanged. Customer net A/R is unchanged.

START TRANSACTION;

SET @facility := '094c6e1e-dd07-48c4-a344-6e9d58cd7861';
SET @customer := 'CUS-2050';
SET @payee := 'MUSA ANCHAU';
SET @acct := '112100';
SET @sub := '112100';
SET @acct_desc := 'Accounts Receivable';
SET @created_by := 'USER-73';
SET @tx_date := '2026-10-12';
SET @ad_amt := 3500000.00;
SET @to_3982 := 1490000.00;
SET @to_7763 := 2010000.00;

-- 1) Pull AD-514 credit off the orphan receipt ref
INSERT INTO general_ledger (
  transaction_date, account_code, account_subhead, dr, cr,
  account_description, transaction_description, reference_number,
  purpose_of_payment, payee, created_by, facility_id, status, type,
  transaction_ref, created_at, updated_at
) VALUES
(
  @tx_date, @acct, @sub, @to_3982, 0,
  @acct_desc,
  'Reallocate AD-514 receivable credit onto INV-3982 — MUSA ANCHAU',
  'AD-514',
  'Allocate AD-514 to INV-3982',
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
),
(
  @tx_date, @acct, @sub, @to_7763, 0,
  @acct_desc,
  'Reallocate AD-514 receivable credit onto INV-7763 — MUSA ANCHAU',
  'AD-514',
  'Allocate AD-514 to INV-7763',
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
);

-- 2) Apply those credits onto the invoices
INSERT INTO general_ledger (
  transaction_date, account_code, account_subhead, dr, cr,
  account_description, transaction_description, reference_number,
  purpose_of_payment, payee, created_by, facility_id, status, type,
  transaction_ref, created_at, updated_at
) VALUES
(
  @tx_date, @acct, @sub, 0, @to_3982,
  @acct_desc,
  'AD-514 balance payment applied — INV-3982 — MUSA ANCHAU',
  'INV-3982',
  'Allocate AD-514 to INV-3982',
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
),
(
  @tx_date, @acct, @sub, 0, @to_7763,
  @acct_desc,
  'AD-514 balance payment applied — INV-7763 — MUSA ANCHAU',
  'INV-7763',
  'Allocate AD-514 to INV-7763',
  @payee, @created_by, @facility, 'posted', 'receivable',
  @customer, NOW(), NOW()
);

-- 3) Audit trail on customer_entries
INSERT INTO customer_entries (
  customerNo, description, qty_in, qty_out, cost,
  facilityId, mode_of_payment, link_id, type, receiptNo,
  bank_account_id, created_by, created_at
) VALUES
(
  @customer,
  'AD-514 allocated to INV-3982',
  0, 0, @to_3982,
  @facility, 'BANK TRANSFER', 'INV-3982', 'deposit', 'AD-514',
  NULL, @created_by, NOW()
),
(
  @customer,
  'AD-514 allocated to INV-7763',
  0, 0, @to_7763,
  @facility, 'BANK TRANSFER', 'INV-7763', 'deposit', 'AD-514',
  NULL, @created_by, NOW()
);

-- Sanity checks (must be 0 on AD-514 AR and INV-3982; INV-7763 = 1,490,000)
SELECT 'AD-514 AR' AS label,
  ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr-cr ELSE 0 END),2) AS bal
FROM general_ledger
WHERE facility_id=@facility AND reference_number='AD-514'
UNION ALL
SELECT 'INV-3982 AR',
  ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr-cr ELSE 0 END),2)
FROM general_ledger
WHERE facility_id=@facility AND reference_number='INV-3982'
UNION ALL
SELECT 'INV-7763 AR',
  ROUND(SUM(CASE WHEN type IN ('receivable','recevable') THEN dr-cr ELSE 0 END),2)
FROM general_ledger
WHERE facility_id=@facility AND reference_number='INV-7763';

COMMIT;
