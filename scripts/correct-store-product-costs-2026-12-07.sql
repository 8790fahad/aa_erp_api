-- Restate remaining inbound stock to the purchase prices on the
-- STORE PRODUCT COST CORRECTION SCHEDULE. Sales (qty_out) are left as posted.
-- Facility: Yammusa Global Farms

START TRANSACTION;

-- 1 A.P Store / BUA Rice India → 57,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 57000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P010'
  AND se.qty_in > 0
  AND br.branch_name = 'A.P STORE'
  AND ABS(se.cost_price - 57000) > 0.5;

-- 2 Gidan Banki / Dangote Salt → 18,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 18000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P028'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN BANKI'
  AND ABS(se.cost_price - 18000) > 0.5;

-- 3 Gidan Banki / IRS Pasta → 12,300
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 12300
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P002'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN BANKI'
  AND ABS(se.cost_price - 12300) > 0.5;

-- 4 Gidan Banki / Rafa 85x52 → 8,700 (inbound already 8,700)

-- 5 Gidan Idi Kano / Rafa 22x162 → 8,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 8000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P026'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN IDI KANO'
  AND ABS(se.cost_price - 8000) > 0.5;

-- 6 Gidan Idi Kano / Rafa 40x92 → 7,900 (inbound already 7,900)

-- 7 Gidan Kifi / Dangote Salt → 18,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 18000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P028'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN KIFI'
  AND ABS(se.cost_price - 18000) > 0.5;

-- 8 Gidan Kifi / IRS Pasta → 12,300
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 12300
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P002'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN KIFI'
  AND ABS(se.cost_price - 12300) > 0.5;

-- 9 Gidan Kifi / IRS Macaroni Cavatto → 11,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 11000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P003'
  AND se.qty_in > 0
  AND br.branch_name = 'GIDAN KIFI'
  AND ABS(se.cost_price - 11000) > 0.5;

-- 10 Gidan Kifi / Rafa 22x162 → 8,000 (inbound already 8,000)

-- Gidan Kifi / BUA Rice India → 57,000 (no remaining inbound at this store)

-- 11 Jogana / IRS Macaroni Cavatto → 10,500
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 10500
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P003'
  AND se.qty_in > 0
  AND br.branch_name = 'JOGANA STORE'
  AND ABS(se.cost_price - 10500) > 0.5;

-- 12 Kwanar Danja / IRS DUSA 2 → 13,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 13000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'PROD-00384'
  AND se.qty_in > 0
  AND se.type <> 'sales'
  AND br.branch_name = 'KWANAR DANJA STORE'
  AND ABS(se.cost_price - 13000) > 0.5;

-- 14 Kwanar Danja / IRS DUSA 1 (15,400 on hand) → 15,000
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 15000
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'PROD-00381'
  AND se.qty_in > 0
  AND se.type <> 'sales'
  AND br.branch_name = 'KWANAR DANJA STORE'
  AND ABS(se.cost_price - 15000) > 0.5;

-- Shateemah / Crown Pasta Slim → 12,550
UPDATE store_entries se
INNER JOIN branches br ON br.id = se.branchId AND br.facilityId = se.facilityId
SET se.cost_price = 12550
WHERE se.facilityId = '094c6e1e-dd07-48c4-a344-6e9d58cd7861'
  AND se.product_id = 'P013'
  AND se.qty_in > 0
  AND se.type <> 'sales'
  AND br.branch_name = 'SHATTEEMAH STORE'
  AND ABS(se.cost_price - 12550) > 0.5;

-- Product cards (default cost) were holding the blended averages
UPDATE products SET cost_price = 57000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P010';
UPDATE products SET cost_price = 18000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P028';
UPDATE products SET cost_price = 12300
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P002';
UPDATE products SET cost_price = 8700
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P023';
UPDATE products SET cost_price = 8000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P026';
UPDATE products SET cost_price = 7900
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P044';
UPDATE products SET cost_price = 11000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P003';
UPDATE products SET cost_price = 13000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'PROD-00384';
UPDATE products SET cost_price = 15000
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'PROD-00381';
UPDATE products SET cost_price = 12550
WHERE facility_id = '094c6e1e-dd07-48c4-a344-6e9d58cd7861' AND sku = 'P013';

COMMIT;
