"use strict";
module.exports = (sequelize, DataTypes) => {
  const Business = sequelize.define(
    "business",
    {
      id: {
        type: DataTypes.STRING(50),
        allowNull: false,
        primaryKey: true,
      },
      rc: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      costing_method: {
        type: DataTypes.ENUM("process_costing", "job_product_costing"),
        allowNull: true,
        defaultValue: "",
      },
      depreciation_method: {
        type: DataTypes.ENUM("Straight Line", "Reducing Balance"),
        allowNull: false,
        defaultValue: "Straight Line",
        comment: "Default fixed-asset depreciation method for new assets",
      },
      auto_depreciation_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "When true, cron runs bulk depreciation on schedule",
      },
      auto_depreciation_frequency: {
        type: DataTypes.ENUM("monthly", "quarterly", "yearly"),
        allowNull: false,
        defaultValue: "monthly",
        comment: "How often auto depreciation runs",
      },
      auto_depreciation_day: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
        comment: "Day of month (1-28) to run auto depreciation",
      },
      auto_depreciation_last_run: {
        type: DataTypes.DATEONLY,
        allowNull: true,
        comment: "Last successful auto depreciation run date",
      },
      invoice_closing_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, unpaid invoices still on Verification Points (including unapproved credit) auto-reverse after daily closing time",
      },
      invoice_closing_time: {
        type: DataTypes.STRING(5),
        allowNull: false,
        defaultValue: "17:00",
        comment: "Daily closing time HH:mm (local business timezone)",
      },
      invoice_closing_timezone: {
        type: DataTypes.STRING(64),
        allowNull: false,
        defaultValue: "Africa/Lagos",
        comment: "IANA timezone for invoice closing time",
      },
      invoice_closing_last_run: {
        type: DataTypes.DATEONLY,
        allowNull: true,
        comment: "Last date daily invoice auto-reverse ran",
      },
      financial_year_start_month: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
        comment:
          "Month the financial year starts (1=January … 12=December)",
      },
      session_lock_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, all users of this business auto-lock after idle minutes",
      },
      session_lock_idle_minutes: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 10,
        comment: "Idle minutes before session lock (1–240) for this business",
      },
      workflow_mail_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment:
          "When true, process workflow emails (invoice, memo, journal, etc.) are sent. In-app notifications still work when false.",
      },
      workflow_mail_processes: {
        type: DataTypes.JSON,
        allowNull: true,
        comment:
          "Per-process email toggles (invoice, memo, …). Missing key defaults to on when master is enabled.",
      },
      login_hours_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, only after-hours-checked users may sign in outside opening–closing time",
      },
      login_opening_time: {
        type: DataTypes.STRING(5),
        allowNull: false,
        defaultValue: "08:00",
        comment: "Daily opening time HH:mm for staff login",
      },
      login_closing_time: {
        type: DataTypes.STRING(5),
        allowNull: false,
        defaultValue: "17:00",
        comment: "Daily closing time HH:mm for staff login",
      },
      login_hours_timezone: {
        type: DataTypes.STRING(64),
        allowNull: false,
        defaultValue: "Africa/Lagos",
        comment: "IANA timezone for staff login opening/closing hours",
      },
      pro_bono_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      tin: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      vat_policy: {
        type: DataTypes.ENUM("vat_exclusive", "vat_inclusive", "all"),
        allowNull: true,
        defaultValue: "all",
      },
      show_vat_on_sales_invoice: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment:
          "When true, sales invoice shows VAT. When false, exclusive VAT is folded into unit price and VAT lines are hidden.",
      },
      sales_invoice_print_in_color: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, sales invoices print in color. When false (default), they print black and white.",
      },
      vat_account_code: {
        type: DataTypes.STRING(20),
        allowNull: true,
        comment: "Default VAT account head (Output VAT / VAT payable)",
      },
      recon_cash_account_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
        comment: "Default till / cash-on-hand head for Collection Reconciliation",
      },
      recon_safe_account_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
        comment: "Default Safe head for Collection Reconciliation",
      },
      recon_shortage_account_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
        comment: "Default shortage head for Collection Reconciliation",
      },
      recon_auto_save_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: "When true, open hand-ins save automatically after the set time",
      },
      recon_auto_save_time: {
        type: DataTypes.STRING(5),
        allowNull: true,
        defaultValue: "18:00",
        comment: "Local HH:mm when automatic hand-in save runs",
      },
      recon_auto_save_timezone: {
        type: DataTypes.STRING(64),
        allowNull: true,
        defaultValue: "Africa/Lagos",
      },
      recon_auto_save_last_run: {
        type: DataTypes.STRING(10),
        allowNull: true,
        comment: "YYYY-MM-DD of the last automatic hand-in save",
      },
      vat_payment_reminder_last_sent: {
        type: DataTypes.STRING(7),
        allowNull: true,
        comment: "YYYY-MM of last VAT payment reminder sent on the 21st",
      },
      business_name: {
        type: DataTypes.STRING(100),
        allowNull: false,
      },
      business_address: {
        type: DataTypes.STRING(400),
        allowNull: true,
      },
      business_logo: {
        type: DataTypes.TEXT("long"),
        allowNull: true,
      },
      document_header_style: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: "text",
        comment: "Document/print header layout: text | logo",
      },
      description: {
        type: DataTypes.STRING(400),
        allowNull: true,
      },
      // Enable/disable AA ERP online ordering (WhatsApp store, etc.)
      enable_online_ordering: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, business can expose products to online ordering channels (e.g. WhatsApp store)",
      },
      marketplace_slug: {
        type: DataTypes.STRING(50),
        allowNull: true,
        unique: true,
        comment:
          "Short slug for marketplace tiny link (e.g. aa_erp.org/ma)",
      },
      link_user: {
        type: DataTypes.STRING(50),
        allowNull: true,
        unique: true,
        comment:
          "Custom username for marketplace link (e.g. aa_erp.org/i/myshop)",
      },
      marketplace_tiny_link: {
        type: DataTypes.STRING(255),
        allowNull: true,
        comment:
          "External shortened URL for storefront (TinyLink / URL shortener)",
      },
      enable_marketplace_social_media: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment:
          "When true, social media handles are shown on the FlowSpace storefront",
      },
      marketplace_social_media: {
        type: DataTypes.JSON,
        allowNull: true,
        comment:
          "Social handles object: instagram, facebook, x, linkedin, whatsapp, telegram",
      },
      opening_balance_equity: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      primary_color: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      secondary_color: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      tertiary_color: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      payable_code: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      wip: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      abnormal_loss_account: {
        type: DataTypes.STRING(20),
        allowNull: true,
        comment: "Chart account code for abnormal production waste (loss)",
      },
      scrap_inventory_account: {
        type: DataTypes.STRING(20),
        allowNull: true,
        comment: "Chart account code for recyclable scrap inventory",
      },
      sale_revenue_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      cost_of_sale: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      fax: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      tin: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      business_email: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      receivable_code: {
        type: DataTypes.STRING(50),
        allowNull: false,
      },
      valuation_date:{
         type: DataTypes.ENUM(
         'All', 'Daily', 'Weekly', 'Monthly', 'Yearly'
        ),
        allowNull: false,
      },
      finished_goods_code: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      license_type: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      license_expiry: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      license_last_renewal: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      business_type: {
        type: DataTypes.ENUM(
          "services",
          "retailers",
          "recycling",
          "manufacturing",
          "contractors",
        ),
        allowNull: false,
      },
      business_phone: {
        type: DataTypes.STRING(120),
        allowNull: true,
      },
      business_includes_logistics: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      allow_sales_without_stock: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      /** When false, invoice lines keep the product selling price and cannot be typed over. */
      allow_invoice_selling_price: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      /** When true, bills and goods received only offer products for the selected default supplier. */
      filter_products_by_default_supplier: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      paye_auto_calculation: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment: "When true, PAYE is computed automatically from pay components and tax settings",
      },
      /** Supplier bill (direct purchase): Finished Good / Resalable / By-Product stock-in uses sales zone (for sales). */
      price_setup_resalable_on_purchase: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      /** When true, production correction tools are available for this business. */
      enable_production_correction: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      /** When true, Material Requisition menu and flow are available. */
      enable_material_requisition: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      business_admin: {
        type: DataTypes.STRING(50),
        allowNull: false,
      },
      created_at: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      prefix: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      other_receivable_code: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      receivable_accural_code: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      payable_accural_code: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      other_payable_code: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      seal: {
        type: DataTypes.TEXT("long"),
        allowNull: true,
      },
      stamp: {
        type: DataTypes.TEXT("long"),
        allowNull: true,
      },
      inv_ev_m: {
        type: DataTypes.ENUM(
          "Weighted Average Cost",
          "LIFO",
          "FIFO",
          "Batch by Batch",
        ),
        allowNull: false,
        defaultValue: "Weighted Average Cost",
      },
      default_valuation_source: {
        type: DataTypes.ENUM("default_cost", "system_valuation"),
        allowNull: true,
        defaultValue: "default_cost",
        comment:
          "Use default cost (product cost_price) or system valuation method (inv_ev_m: Weighted Average, FIFO, LIFO)",
      },
      valuation_date: {
        type: DataTypes.ENUM("All", "Daily", "Weekly", "Monthly", "Yearly"),
        allowNull: true,
        defaultValue: "All",
        comment:
          "Inventory Valuation frequency - All (default), Daily, Weekly, Monthly, Yearly",
      },
      dashboard_widgets: {
        type: DataTypes.TEXT("long"),
        allowNull: true,
      },
      default_receipt_type: {
        type: DataTypes.ENUM("pdf", "terminal", "a5"),
        allowNull: false,
        defaultValue: "pdf",
        comment:
          "Default receipt format for sales — pdf (A4), a5 (A5), or terminal (80mm thermal)",
      },
      print_delivery_order: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
        comment:
          "When true, invoice preview/print includes the Delivery Order section",
      },
      delivery_order_format: {
        type: DataTypes.ENUM("match", "thermal"),
        allowNull: false,
        defaultValue: "match",
        comment:
          "Delivery Order layout: match invoice paper, or thermal 80mm",
      },
      delivery_document_type: {
        type: DataTypes.ENUM("delivery_order", "goods_issue_note"),
        allowNull: false,
        defaultValue: "delivery_order",
        comment:
          "Secondary slip: Delivery Order (vehicle/driver) or Goods Issue Note",
      },
      customer_notes: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: "Default customer notes shown on sales invoices",
      },
      terms_conditions: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment:
          "Important note printed on sales invoice / delivery order (and terms)",
      },
      invoice_powered_by: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: "Powered-by / Nexifour line printed on sales invoices",
      },
      aging_periods: {
        type: DataTypes.STRING(255),
        allowNull: true,
        defaultValue: "[30,60,90]",
        comment:
          "JSON array of overdue day cutoffs for AR/AP aging, e.g. [30,60,90]",
      },
    },
    {
      tableName: "business",
      timestamps: true, // Since we have created_at field manually
    },
  );

  Business.associate = (models) => {
    // Business has many Customers
    if (models.Customer) {
      Business.hasMany(models.Customer, {
        foreignKey: "facilityId",
        sourceKey: "id",
        as: "customers",
      });
    }

    // Business has many CustomerEntries
    if (models.CustomerEntry) {
      Business.hasMany(models.CustomerEntry, {
        foreignKey: "facilityId",
        sourceKey: "id",
        as: "customerEntries",
      });
    }

    // Business has many GeneralLedger entries
    if (models.GeneralLedger) {
      Business.hasMany(models.GeneralLedger, {
        foreignKey: "facility_id",
        sourceKey: "id",
        as: "ledgerEntries",
      });
    }

    // Business has many Accounts
    if (models.Account) {
      Business.hasMany(models.Account, {
        foreignKey: "facilityId",
        sourceKey: "id",
        as: "accounts",
      });
    }
  };

  let reconDefaultColsReady = false;
  Business.ensureReconDefaultColumns = async function ensureReconDefaultColumns() {
    if (reconDefaultColsReady) return;
    try {
      const cols = await sequelize.query("SHOW COLUMNS FROM business", {
        type: sequelize.QueryTypes.SELECT,
      });
      const have = new Set(
        (cols || []).map((c) => String(c.Field || c.field || "")),
      );
      const adds = [];
      if (!have.has("recon_cash_account_code")) {
        adds.push("ADD COLUMN recon_cash_account_code VARCHAR(50) NULL");
      }
      if (!have.has("recon_safe_account_code")) {
        adds.push("ADD COLUMN recon_safe_account_code VARCHAR(50) NULL");
      }
      if (!have.has("recon_shortage_account_code")) {
        adds.push("ADD COLUMN recon_shortage_account_code VARCHAR(50) NULL");
      }
      if (!have.has("recon_auto_save_enabled")) {
        adds.push(
          "ADD COLUMN recon_auto_save_enabled TINYINT(1) NOT NULL DEFAULT 0",
        );
      }
      if (!have.has("recon_auto_save_time")) {
        adds.push(
          "ADD COLUMN recon_auto_save_time VARCHAR(5) NULL DEFAULT '18:00'",
        );
      }
      if (!have.has("recon_auto_save_timezone")) {
        adds.push(
          "ADD COLUMN recon_auto_save_timezone VARCHAR(64) NULL DEFAULT 'Africa/Lagos'",
        );
      }
      if (!have.has("recon_auto_save_last_run")) {
        adds.push("ADD COLUMN recon_auto_save_last_run VARCHAR(10) NULL");
      }
      if (adds.length) {
        await sequelize.query(`ALTER TABLE business ${adds.join(", ")}`);
      }
      reconDefaultColsReady = true;
    } catch (err) {
      console.warn("ensureReconDefaultColumns:", err.message);
    }
  };

  return Business;
};
