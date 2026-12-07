-- Unify every character column to utf8mb4 / utf8mb4_unicode_ci so API
-- queries can compare columns with '=' (no CONVERT / COLLATE casts).
-- Safe to re-run: CONVERT TO CHARACTER SET is a no-op when already matching.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET FOREIGN_KEY_CHECKS = 0;
SET UNIQUE_CHECKS = 0;

ALTER DATABASE `nexifour_db`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

DROP VIEW IF EXISTS `bank_list_data`;
DROP VIEW IF EXISTS `general_inventory`;
DROP VIEW IF EXISTS `sales_dep`;
DROP VIEW IF EXISTS `sfp`;
DROP VIEW IF EXISTS `wip_inventory`;

-- Generated column blocks CONVERT TO CHARACTER SET.
ALTER TABLE `store_entries` DROP INDEX `idx_se_zone`;
ALTER TABLE `store_entries` DROP COLUMN `branch_name_norm`;

ALTER TABLE `bak_bakers_pride_47000_general_ledger`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `bak_bakers_pride_47000_store_entries`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `bak_split_merged_invoice`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `bak_vat_reversal_general_ledger`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `bak_vat_reversal_store_entries`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `business`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `crm_segments`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `crm_sms_templates`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `general_ledger`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `salary_status_history`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `salary_structures`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `sales`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `sale_workflows`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `saved_reports`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `semi_finished_costing_templates`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `semi_finished_costing_template_items`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `SequelizeMeta`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `status_form`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `store_entries`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `suppliersinfo`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `suppliersinfo_backup`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `suppliersinfo_clean`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `vat_output_test_history`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE `zz_live_customer_deposit`
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `store_entries`
  ADD COLUMN `branch_name_norm` varchar(100)
    GENERATED ALWAYS AS (lcase(trim(`branch_name`))) STORED;
ALTER TABLE `store_entries`
  ADD KEY `idx_se_zone` (`facilityId`,`branch_name_norm`,`product_id`,`branchId`);

CREATE VIEW `bank_list_data` AS
SELECT
  `ba`.`id` AS `id`,
  `ba`.`account_name` AS `account_name`,
  `ba`.`account_number` AS `account_number`,
  `ba`.`bank_code` AS `bank_code`,
  `ba`.`account_bank_type` AS `account_bank_type`,
  `ba`.`head` AS `account_code`,
  `ba`.`facility_id` AS `facility_id`,
  `ba`.`currency` AS `currency`,
  `ba`.`status` AS `status`,
  (
    SELECT COALESCE(SUM(`gl`.`dr`), 0) - COALESCE(SUM(`gl`.`cr`), 0)
    FROM `general_ledger` `gl`
    WHERE `gl`.`facility_id` = `ba`.`facility_id`
      AND `gl`.`account_code` = `ba`.`head`
  ) AS `balance`
FROM `bank_accounts` `ba`;

CREATE VIEW `general_inventory` AS
SELECT
  SUM(`se`.`qty_in`) - SUM(`se`.`qty_out`) AS `qty`,
  `se`.`branch_name` AS `branch_name`,
  `p`.`status` AS `status`,
  `se`.`facilityId` AS `facilityId`,
  `se`.`product_id` AS `product_id`,
  `p`.`name` AS `name`,
  `p`.`unit_of_measure` AS `unit_of_measure`,
  `p`.`item_type` AS `item_type`,
  `p`.`category` AS `category`,
  `p`.`image_url` AS `image_url`,
  NULL AS `expiry_date`
FROM (`store_entries` `se`
  JOIN `products` `p` ON `se`.`product_id` = `p`.`sku`)
WHERE `se`.`expiry_date` IS NULL OR `se`.`expiry_date` >= CURDATE()
GROUP BY
  `se`.`branch_name`,
  `se`.`facilityId`,
  `se`.`product_id`,
  `p`.`name`,
  `p`.`unit_of_measure`,
  `p`.`status`,
  `p`.`item_type`,
  `p`.`category`,
  `p`.`image_url`
ORDER BY `se`.`facilityId`, `se`.`product_id`;

CREATE VIEW `sales_dep` AS
WITH latest_prices AS (
  SELECT
    `se`.`product_id` AS `product_id`,
    `se`.`facilityId` AS `facilityId`,
    `se`.`branchId` AS `branchId`,
    `se`.`selling_price` AS `selling_price`,
    ROW_NUMBER() OVER (
      PARTITION BY `se`.`product_id`, `se`.`facilityId`, `se`.`branchId`
      ORDER BY `se`.`id` DESC
    ) AS `rn`
  FROM `store_entries` `se`
  WHERE `se`.`branch_name_norm` IN ('for sales', 'for sale', 'resalable', 'finished good')
)
SELECT
  `p`.`sku` AS `sku`,
  `p`.`name` AS `item_name`,
  CONCAT(`p`.`category`, ' (', `p`.`unit_of_measure`, ')') AS `uom_category`,
  `p`.`unit_of_measure` AS `uom`,
  `p`.`taxable` AS `taxable`,
  COALESCE(`se`.`product_id`, `p`.`sku`) AS `product_id`,
  COALESCE(`se`.`facilityId`, `p`.`facility_id`) AS `facilityId`,
  COALESCE(`p`.`selling_price`, `lp`.`selling_price`, 0) AS `selling_price`,
  NULL AS `expiry_date`,
  COALESCE(`pm`.`multiplier_type`) AS `multiplier_type`,
  `se`.`multiplier_id` AS `multiplier_id`,
  COALESCE(SUM(`se`.`qty_in` - `se`.`qty_out`), 0) AS `balance`,
  `p`.`unit_of_measure` AS `unit_of_measure`,
  'for sales' AS `branch_name`,
  `se`.`branchId` AS `branchId`
FROM ((
  (`products` `p`
    LEFT JOIN `store_entries` `se`
      ON `se`.`product_id` = `p`.`sku`
     AND `se`.`facilityId` = `p`.`facility_id`
     AND `se`.`branch_name_norm` IN ('for sales', 'for sale', 'resalable', 'finished good'))
  LEFT JOIN `product_multipliers` `pm` ON `se`.`multiplier_id` = `pm`.`id`)
  LEFT JOIN `latest_prices` `lp`
    ON `lp`.`product_id` = `p`.`sku`
   AND `lp`.`facilityId` = `p`.`facility_id`
   AND `lp`.`branchId` <=> `se`.`branchId`
   AND `lp`.`rn` = 1
)
WHERE `p`.`status` = 'Active'
GROUP BY
  `p`.`sku`,
  `se`.`product_id`,
  `se`.`multiplier_id`,
  `p`.`name`,
  `p`.`category`,
  `p`.`unit_of_measure`,
  `p`.`taxable`,
  `p`.`facility_id`,
  `p`.`selling_price`,
  `se`.`facilityId`,
  `se`.`branchId`,
  `lp`.`selling_price`,
  `pm`.`multiplier_type`
ORDER BY `p`.`name`, `se`.`branchId`;

CREATE VIEW `sfp` AS
SELECT
  `a`.`subhead` AS `id`,
  `a`.`head` AS `parent_id`,
  `a`.`description` AS `description`,
  `a`.`account_type` AS `account_type`,
  `a`.`head` AS `parent`,
  SUM(COALESCE(`g`.`dr`, 0)) - SUM(COALESCE(`g`.`cr`, 0)) AS `balance`
FROM (`account` `a`
  JOIN `general_ledger` `g` ON `g`.`account_subhead` = `a`.`subhead`)
WHERE `a`.`account_type` IN ('asset', 'liability', 'equity')
GROUP BY `a`.`subhead`, `a`.`head`, `a`.`description`, `a`.`account_type`;

CREATE VIEW `wip_inventory` AS
SELECT
  SUM(`se`.`qty_in`) - SUM(`se`.`qty_out`) AS `qty`,
  `se`.`branch_name` AS `branch_name`,
  `p`.`status` AS `status`,
  `se`.`facilityId` AS `facilityId`,
  `se`.`product_id` AS `product_id`,
  `p`.`name` AS `name`,
  `p`.`unit_of_measure` AS `unit_of_measure`,
  NULL AS `expiry_date`
FROM (`store_entries` `se`
  JOIN `products` `p` ON `se`.`product_id` = `p`.`sku`)
WHERE `se`.`branch_name` IN ('Work in Progress', 'Semi Finished')
  AND (`se`.`expiry_date` IS NULL OR `se`.`expiry_date` >= CURDATE())
GROUP BY
  `se`.`branch_name`,
  `se`.`facilityId`,
  `se`.`product_id`,
  `p`.`name`,
  `p`.`unit_of_measure`
ORDER BY `se`.`branch_name`, `se`.`facilityId`, `se`.`product_id`;

SET UNIQUE_CHECKS = 1;
SET FOREIGN_KEY_CHECKS = 1;
