const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const dotenv = require("dotenv");
const crypto = require("crypto");
const { Pool } = require("pg");
const nodemailer = require("nodemailer");
const bcrypt = require("bcryptjs");
const { createPublicAthleteSourceMap, createPublicTournamentData, filterPublicRanking, publicId } = require("./public-data");
const { getR2Config, presignR2 } = require("./r2-storage");

// Load the same on-disk configuration in every PM2 cluster worker. PM2 can
// retain different historical environment values per worker; overriding them
// here prevents a token issued by worker A being rejected by worker B.
dotenv.config({ override: true });

const app = express();
const PORT = process.env.PORT || 2000;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
let JWT_SECRET = process.env.JWT_SECRET || "karate_license_server_super_secret_jwt_key_2026_production_vps_fallback_64chars_long";
if (!JWT_SECRET || JWT_SECRET.length < 64 || JWT_SECRET.includes("CHANGE_ME")) {
  console.warn("Using default fallback JWT_SECRET");
}
const { OAuth2Client } = require("google-auth-library");
const jwt = require("jsonwebtoken");
const axios = require("axios");

const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// --- PostgreSQL Setup ---
const pool = new Pool({
  user: process.env.PG_USER || "postgres",
  host: process.env.PG_HOST || "localhost",
  database: process.env.PG_DATABASE || "karate_license_db",
  password: process.env.PG_PASSWORD || "postgres",
  port: process.env.PG_PORT ? parseInt(process.env.PG_PORT) : 5432,
});

// Test Connection & Initialize Schema
pool.query("SELECT NOW()", (err, res) => {
  if (err) {
    console.error("Lỗi kết nối PostgreSQL:", err.stack);
  } else {
    console.log("Kết nối PostgreSQL thành công:", res.rows[0].now);
    initializeSchema();
    initializeAdminSchema();
    initializeAccountsSchema();
    initializeLicenseManagerPasscodeSchema();
    initializeContentSchema();
    initializeRequestsSchema();
    initializeCommerceSchema();
    initializeTournamentsSchema();
    initializeAthleteProfilesSchema();
    initializeAthleteMediaSchema();
    initializePublicRegistrationSchema();
    // Start cleanup jobs after schemas are ready
    setTimeout(() => {
      cleanupRevokedExpiredLicenses();
      cleanupResolvedRequests();
      cleanupExpiredCloudResultData();
      deleteCloudTournamentsPastRetention();
    }, 5000);
  }
});

const initializeSchema = async () => {
  const createTableQuery = `
    CREATE TABLE IF NOT EXISTS licenses (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      key TEXT UNIQUE NOT NULL,
      raw_key TEXT,
      type VARCHAR(50) NOT NULL,
      client_name VARCHAR(255),
      client_phone VARCHAR(50),
      client_email VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expiry_date TIMESTAMPTZ NOT NULL,
      max_machines INTEGER DEFAULT 1,
      activated_machines TEXT[] DEFAULT '{}',
      status VARCHAR(20) DEFAULT 'active',
      history JSONB DEFAULT '[]'::jsonb
    );
  `;
  try {
    await pool.query(createTableQuery);
    await pool.query("ALTER TABLE licenses ADD COLUMN IF NOT EXISTS smart_schedule_enabled BOOLEAN DEFAULT FALSE;");
    await pool.query("ALTER TABLE licenses ADD COLUMN IF NOT EXISTS smart_schedule_activated_at TIMESTAMPTZ;");
    console.log("Schema initialized successfully.");
  } catch (err) {
    console.error("Error creating schema:", err);
  }
};

const initializeAdminSchema = async () => {
  const createAdminTableQuery = `
    CREATE TABLE IF NOT EXISTS admin_users (
      email VARCHAR(255) PRIMARY KEY,
      name VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  try {
    await pool.query(createAdminTableQuery);

    // Seed initial admins
    const initialAdmins = [
      "luuquan232003@gmail.com",
      "luuquankarate@gmail.com",
    ];
    for (const email of initialAdmins) {
      await pool.query(
        `INSERT INTO admin_users (email, name) VALUES ($1, 'Super Admin') ON CONFLICT (email) DO NOTHING`,
        [email]
      );
    }
    console.log("Admin Schema initialized successfully.");
  } catch (err) {
    console.error("Error creating admin schema:", err);
  }
};

const initializeAccountsSchema = async () => {
  const createTableQuery = `
    CREATE TABLE IF NOT EXISTS admin_accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      username VARCHAR(100) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  try {
    await pool.query(createTableQuery);

    // Never create a known default password. The first website administrator
    // is seeded only when the VPS provides both environment variables.
    const initialUsername = String(process.env.WEB_ADMIN_USERNAME || "").trim();
    const initialPassword = String(process.env.WEB_ADMIN_INITIAL_PASSWORD || "");
    if (initialUsername && initialPassword.length >= 12) {
      const passwordHash = await bcrypt.hash(initialPassword, 12);
      await pool.query(
        `INSERT INTO admin_accounts (username, password_hash, display_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (username) DO NOTHING`,
        [initialUsername, passwordHash, process.env.WEB_ADMIN_DISPLAY_NAME || "K-SPORT Admin"]
      );
      console.log(`Website admin account is ready: ${initialUsername}`);
    } else {
      console.warn("Website admin seed skipped: WEB_ADMIN_USERNAME and a 12+ character WEB_ADMIN_INITIAL_PASSWORD are required.");
    }
    const legacy = await pool.query("SELECT password_hash FROM admin_accounts WHERE username = 'admin' LIMIT 1");
    if (legacy.rowCount && await bcrypt.compare("admin123", legacy.rows[0].password_hash)) {
      await pool.query("DELETE FROM admin_accounts WHERE username = 'admin'");
      console.log("Removed insecure legacy admin account.");
    }
    console.log("Accounts Schema initialized successfully.");
  } catch (err) {
    console.error("Error creating accounts schema:", err);
  }
};

const initializeRequestsSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS license_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        license_key TEXT,
        machine_id TEXT NOT NULL,
        request_type VARCHAR(50) NOT NULL,
        contact_info TEXT,
        message TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        resolved_at TIMESTAMPTZ,
        admin_note TEXT
      );
    `);
    console.log("Requests Schema initialized successfully.");
  } catch (err) {
    console.error("Error creating requests schema:", err);
  }
};

// The secondary passcode protects high-risk license operations. Only a bcrypt
// hash is persisted; the original six digits are never stored or logged.
const initializeLicenseManagerPasscodeSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS license_manager_passcode (
        id TEXT PRIMARY KEY DEFAULT 'default',
        passcode_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by TEXT
      );
    `);
    console.log("License manager passcode schema initialized successfully.");
  } catch (err) {
    console.error("Error creating license manager passcode schema:", err);
  }
};

// Public-website content is intentionally kept separate from tournament data.
// Only an authenticated website administrator can create or publish it.
const initializeContentSchema = async () => {
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto;");
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public_news (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        slug VARCHAR(180) UNIQUE NOT NULL,
        title VARCHAR(300) NOT NULL,
        category VARCHAR(120) NOT NULL DEFAULT 'Tin tức',
        summary TEXT NOT NULL DEFAULT '',
        body JSONB NOT NULL DEFAULT '[]'::jsonb,
        image_url TEXT NOT NULL DEFAULT '',
        published_at DATE NOT NULL DEFAULT CURRENT_DATE,
        is_published BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS public_banners (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        eyebrow VARCHAR(180) NOT NULL DEFAULT '',
        title VARCHAR(300) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        image_url TEXT NOT NULL DEFAULT '',
        primary_label VARCHAR(100) NOT NULL DEFAULT '',
        primary_href VARCHAR(500) NOT NULL DEFAULT '',
        secondary_label VARCHAR(100) NOT NULL DEFAULT '',
        secondary_href VARCHAR(500) NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0,
        is_published BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    console.log("Public content schema initialized successfully.");
  } catch (err) {
    console.error("Error creating public content schema:", err);
  }
};

const initializeCommerceSchema = async () => {
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto;");

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pricing_plans (
        id TEXT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        license_type VARCHAR(50) NOT NULL,
        duration_days INTEGER NOT NULL,
        max_machines INTEGER NOT NULL DEFAULT 1,
        price_vnd INTEGER NOT NULL DEFAULT 0,
        features TEXT[] DEFAULT '{}',
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INTEGER DEFAULT 0,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS payment_settings (
        id TEXT PRIMARY KEY DEFAULT 'default',
        bank_id VARCHAR(50),
        account_no VARCHAR(50),
        account_name VARCHAR(100),
        qr_template VARCHAR(50) DEFAULT 'compact2',
        qr_image_url TEXT,
        instructions TEXT,
        contact_phone VARCHAR(50),
        contact_email VARCHAR(255),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query("ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS qr_image_url TEXT;");

    await pool.query(`
      CREATE TABLE IF NOT EXISTS payment_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_code VARCHAR(32) UNIQUE NOT NULL,
        plan_id TEXT REFERENCES pricing_plans(id),
        plan_name VARCHAR(255) NOT NULL,
        license_type VARCHAR(50) NOT NULL,
        duration_days INTEGER NOT NULL,
        max_machines INTEGER NOT NULL,
        amount_vnd INTEGER NOT NULL,
        machine_id TEXT NOT NULL,
        customer_name VARCHAR(255),
        customer_phone VARCHAR(50),
        customer_email VARCHAR(255),
        note TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        license_key TEXT,
        admin_note TEXT,
        order_kind VARCHAR(40) DEFAULT 'new_license',
        target_license_key TEXT,
        include_smart_schedule BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        paid_at TIMESTAMPTZ
      );
    `);
    await pool.query("ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS order_kind VARCHAR(40) DEFAULT 'new_license';");
    await pool.query("ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS target_license_key TEXT;");
    await pool.query("ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS include_smart_schedule BOOLEAN DEFAULT FALSE;");

    await pool.query(`
      INSERT INTO pricing_plans
        (id, name, description, license_type, duration_days, max_machines, price_vnd, features, sort_order)
      VALUES
        ('tournament', 'Goi License theo giai', 'Dung cho mot giai dau', 'tournament', 30, 1, 400000,
          ARRAY['Quan ly VDV', 'Quan ly HLV', 'Boc tham tu dong', 'Xuat Sigma', 'Quan ly ket qua'], 1),
        ('support', 'Goi Ho tro Online toan giai', 'Kem ho tro van hanh online', 'yearly', 30, 1, 800000,
          ARRAY['Ho tro nhap du lieu dau vao', 'Ho tro van hanh online', 'Xuat Sigma', 'Tong ket toan giai'], 2),
        ('smart_schedule_addon', 'Smart Schedule Pro (CP-SAT)', 'Mo khoa xep lich toi uu CP-SAT cho License hien tai', 'addon', 0, 1, 100000,
          ARRAY['Greedy + CP-SAT Optimization', 'Can bang tham & giam Sigma', 'Gian cach gio nghi VDV', 'Schedule Validator doc lap'], 3)
      ON CONFLICT (id) DO NOTHING;
    `);

    await pool.query(`
      INSERT INTO payment_settings (id, qr_template, instructions, contact_email)
      VALUES ('default', 'compact2', 'Chuyen khoan dung noi dung ma don hang de duoc xu ly nhanh.', 'luuquankarate@gmail.com')
      ON CONFLICT (id) DO NOTHING;
    `);

    console.log("Commerce schema initialized successfully.");
  } catch (err) {
    console.error("Error creating commerce schema:", err);
  }
};

const initializeTournamentsSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cloud_tournaments (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(500) NOT NULL,
        machine_id VARCHAR(255),
        start_date VARCHAR(50),
        end_date VARCHAR(50),
        location TEXT,
        total_athletes INTEGER DEFAULT 0,
        total_categories INTEGER DEFAULT 0,
        data_size INTEGER DEFAULT 0,
        last_synced_at TIMESTAMPTZ DEFAULT NOW(),
        status VARCHAR(50) DEFAULT 'ACTIVE',
        is_purged BOOLEAN DEFAULT FALSE,
        backup_data JSONB,
        summary JSONB DEFAULT '{}'::jsonb,
        owner_license_id UUID,
        authorized_machine_id VARCHAR(255),
        is_public BOOLEAN DEFAULT FALSE,
        public_data JSONB
      );
      ALTER TABLE cloud_tournaments ADD COLUMN IF NOT EXISTS owner_license_id UUID;
      ALTER TABLE cloud_tournaments ADD COLUMN IF NOT EXISTS authorized_machine_id VARCHAR(255);
      ALTER TABLE cloud_tournaments ADD COLUMN IF NOT EXISTS is_public BOOLEAN DEFAULT FALSE;
      ALTER TABLE cloud_tournaments ADD COLUMN IF NOT EXISTS public_data JSONB;
      CREATE INDEX IF NOT EXISTS idx_cloud_public_read
        ON cloud_tournaments (last_synced_at DESC)
        WHERE is_public = TRUE AND public_data IS NOT NULL;
    `);
    console.log("Tournaments schema initialized successfully.");
  } catch (err) {
    console.error("Error creating tournaments schema:", err);
  }
};

// A durable athlete ID belongs to the license owner, not to a tournament or
// registration row. It is the only identifier used to join later entries.
const initializeAthleteProfilesSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS athlete_profiles (
        athlete_id UUID PRIMARY KEY,
        owner_license_id UUID NOT NULL,
        display_name VARCHAR(200) NOT NULL,
        normalized_name VARCHAR(240) NOT NULL,
        birth_date VARCHAR(20),
        birth_year INTEGER,
        gender VARCHAR(20),
        club_name VARCHAR(240),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_athlete_profiles_lookup
        ON athlete_profiles (owner_license_id, normalized_name, birth_date, birth_year, gender);
    `);
    console.log("Athlete profiles schema initialized successfully.");
  } catch (err) {
    console.error("Error creating athlete profiles schema:", err);
  }
};

// New table only: it never backfills or mutates historical tournaments.
const initializeAthleteMediaSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS athlete_media (
        athlete_id TEXT PRIMARY KEY,
        owner_license_id UUID NOT NULL,
        public_athlete_id VARCHAR(64) UNIQUE NOT NULL,
        object_key TEXT NOT NULL,
        content_type VARCHAR(100) NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
        is_public BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ,
        approved_by TEXT
      );
      ALTER TABLE athlete_media ADD COLUMN IF NOT EXISTS owner_license_id UUID;
      CREATE INDEX IF NOT EXISTS idx_athlete_media_public
        ON athlete_media (public_athlete_id) WHERE is_public = TRUE;
    `);
    console.log("Athlete media schema initialized successfully.");
  } catch (err) {
    console.error("Error creating athlete media schema:", err);
  }
};

// Records the source of photos submitted from the public registration site.
// It is intentionally separate from historical tournament data and remains
// private until an authenticated Admin approves the photo for publication.
const initializePublicRegistrationSchema = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public_registration_media (
        athlete_id TEXT PRIMARY KEY,
        tournament_id VARCHAR(255) NOT NULL,
        club_id TEXT NOT NULL,
        owner_license_id UUID NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_public_registration_media_tournament
        ON public_registration_media (tournament_id);
    `);
    console.log("Public registration media schema initialized successfully.");
  } catch (err) {
    console.error("Error creating public registration media schema:", err);
  }
};

const createLicenseRecord = async (
  {
    type,
    days,
    maxMachines,
    clientName,
    clientPhone,
    clientEmail,
    notes,
    smartScheduleEnabled = false,
  },
  db = pool
) => {
  const duration = parseInt(days) || 30;
  const machines = parseInt(maxMachines) || 1;
  const licenseType = type || "trial";
  const client = clientName || "Unknown";
  const phone = clientPhone || null;
  const email = clientEmail || null;
  const note = notes || null;

  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() + duration);

  const licenseId = crypto.randomUUID();
  const licenseDataContent = {
    id: licenseId,
    v: 2,
    t: licenseType,
    o: client,
    c: new Date().toISOString(),
    e: expiryDate.toISOString(),
    mm: machines,
    tmids: [],
    kv: 1,
  };

  const rawKey = Buffer.from(JSON.stringify(licenseDataContent)).toString(
    "base64"
  );
  const prefix = licenseType.charAt(0).toUpperCase();
  const chunks = rawKey.match(/.{1,5}/g) || [];
  const formattedKey = `KRT-${prefix}-${chunks.slice(0, 5).join("-")}`;

  const result = await db.query(
    `
      INSERT INTO licenses (id, key, raw_key, type, client_name, client_phone, client_email, notes, expiry_date, max_machines, status, smart_schedule_enabled, smart_schedule_activated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, CASE WHEN $11 THEN NOW() ELSE NULL END)
      RETURNING *;
    `,
    [
      licenseId,
      formattedKey,
      rawKey,
      licenseType,
      client,
      phone,
      email,
      note,
      expiryDate,
      machines,
      Boolean(smartScheduleEnabled),
    ]
  );

  const newLicense = result.rows[0];
  return {
    key: newLicense.key,
    raw: newLicense.raw_key,
    type: newLicense.type,
    clientName: newLicense.client_name,
    expiryDate: newLicense.expiry_date,
    maxMachines: newLicense.max_machines,
    smartScheduleEnabled: Boolean(newLicense.smart_schedule_enabled),
  };
};

const buildVietQrUrl = (settings, order) => {
  if (!settings?.bank_id || !settings?.account_no || !settings?.account_name) {
    return settings?.qr_image_url || null;
  }
  const normalizedBankId = normalizeVietQrBankId(settings.bank_id);
  const bankId = encodeURIComponent(normalizedBankId);
  const accountNo = encodeURIComponent(settings.account_no);
  const template = encodeURIComponent(settings.qr_template || "compact2");
  const params = new URLSearchParams({
    amount: String(order.amount_vnd),
    addInfo: order.order_code,
    accountName: settings.account_name,
  });
  return `https://img.vietqr.io/image/${bankId}-${accountNo}-${template}.png?${params.toString()}`;
};

const normalizeVietQrBankId = (bankId) => {
  const value = String(bankId || "").trim();
  const normalized = value.toLowerCase();
  if (normalized.includes("timo")) return "TIMO";
  if (
    normalized.includes("bvbank") ||
    normalized.includes("ban viet") ||
    normalized.includes("bản việt") ||
    normalized.includes("viet capital")
  ) {
    return "VCCB";
  }
  return value.toUpperCase();
};

// === AUTO-CLEANUP FUNCTIONS ===

// A tournament can have an ISO date (YYYY-MM-DD...) or an older free-form
// date.  Prefer its end date when available; otherwise use the last sync so
// legacy records are still cleaned up after they become inactive.
const getExpiredCloudTournamentIds = async (retentionDays = 7) => {
  const result = await pool.query(
    `SELECT id
     FROM cloud_tournaments
     WHERE COALESCE(
       CASE
         WHEN end_date ~ '^\\d{4}-\\d{2}-\\d{2}'
           THEN SUBSTRING(end_date FROM 1 FOR 10)::date
         ELSE NULL
       END,
       last_synced_at::date
     ) <= CURRENT_DATE - $1::integer`,
    [retentionDays]
  );
  return result.rows.map((row) => row.id);
};

const autoPurgeOldTournaments = async (retentionDays = 7) => {
  try {
    const expiredIds = await getExpiredCloudTournamentIds(retentionDays);
    if (expiredIds.length === 0) return { purgedCount: 0, tournamentIds: [] };

    const result = await pool.query(
      `UPDATE cloud_tournaments
       SET backup_data = NULL, is_purged = TRUE, status = 'PURGED'
       WHERE id = ANY($1::text[]) AND is_purged = FALSE
       RETURNING id, name`,
      [expiredIds]
    );
    if (result.rowCount > 0) {
      console.log(`[Auto-Purge] Purged heavy data for ${result.rowCount} old tournament(s)`);
    }
    return { purgedCount: result.rowCount, tournamentIds: expiredIds };
  } catch (err) {
    console.error("[Auto-Purge] Error during auto purge:", err);
    return { purgedCount: 0, tournamentIds: [] };
  }
};

// Result-relay rows are only a delivery buffer between Secretary and Admin.
// Once a tournament has been over for 7 days, Admin already has its synced
// data, so remove the relay payloads as well to keep PostgreSQL storage bounded.
const cleanupExpiredCloudResultData = async (retentionDays = 7) => {
  try {
    const { tournamentIds } = await autoPurgeOldTournaments(retentionDays);
    if (tournamentIds.length === 0) return;

    // The relay table is created lazily for installations that use Internet
    // result sync.  Ensure it exists before attempting cleanup.
    await ensureCloudResultRelayTable();
    const result = await pool.query(
      "DELETE FROM cloud_result_relay WHERE tournament_id = ANY($1::text[]) RETURNING id",
      [tournamentIds]
    );
    if (result.rowCount > 0) {
      console.log(`[Auto-Purge] Deleted ${result.rowCount} Secretary relay record(s) for expired tournament(s)`);
    }
  } catch (err) {
    console.error("[Auto-Purge] Error cleaning Secretary relay data:", err);
  }
};

// After one year, even the lightweight tournament metadata is no longer
// needed. Delete the whole Cloud record (and any defensive leftover relay
// rows) so historical tournaments cannot accumulate forever.
const deleteCloudTournamentsPastRetention = async (retentionDays = 365) => {
  try {
    const tournamentIds = await getExpiredCloudTournamentIds(retentionDays);
    if (tournamentIds.length === 0) return;

    await ensureCloudResultRelayTable();
    await pool.query(
      "DELETE FROM cloud_result_relay WHERE tournament_id = ANY($1::text[])",
      [tournamentIds]
    );
    const result = await pool.query(
      "DELETE FROM cloud_tournaments WHERE id = ANY($1::text[]) RETURNING id, name",
      [tournamentIds]
    );
    if (result.rowCount > 0) {
      console.log(`[Auto-Delete] Permanently deleted ${result.rowCount} tournament record(s) older than ${retentionDays} days`);
    }
  } catch (err) {
    console.error("[Auto-Delete] Error deleting expired Cloud tournaments:", err);
  }
};

// Delete revoked and expired licenses
const cleanupRevokedExpiredLicenses = async () => {
  try {
    // Delete revoked licenses
    const revokedResult = await pool.query(
      "DELETE FROM licenses WHERE status = 'revoked' RETURNING id"
    );
    if (revokedResult.rowCount > 0) {
      console.log(
        `[Cleanup] Deleted ${revokedResult.rowCount} revoked license(s)`
      );
    }

    // Delete expired licenses (status active but expiry_date has passed)
    const expiredResult = await pool.query(
      "DELETE FROM licenses WHERE status = 'active' AND expiry_date < NOW() RETURNING id"
    );
    if (expiredResult.rowCount > 0) {
      console.log(
        `[Cleanup] Deleted ${expiredResult.rowCount} expired license(s)`
      );
    }
  } catch (err) {
    console.error("[Cleanup] Error cleaning up licenses:", err.message);
  }
};

// Delete resolved requests older than 7 days
const cleanupResolvedRequests = async () => {
  try {
    const result = await pool.query(
      "DELETE FROM license_requests WHERE status = 'resolved' AND resolved_at < NOW() - INTERVAL '7 days' RETURNING id"
    );
    if (result.rowCount > 0) {
      console.log(
        `[Cleanup] Deleted ${result.rowCount} resolved request(s) older than 7 days`
      );
    }
  } catch (err) {
    console.error("[Cleanup] Error cleaning up requests:", err.message);
  }
};

// Run cleanup every hour. Backups/relay data are removed after 7 days; the
// remaining Cloud tournament record is permanently deleted after one year.
setInterval(() => {
  cleanupRevokedExpiredLicenses();
  cleanupResolvedRequests();
  cleanupExpiredCloudResultData();
  deleteCloudTournamentsPastRetention();
}, 60 * 60 * 1000);

// --- Email Notification ---
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "", // App Password from Google
  },
});

const SUPER_ADMIN_EMAILS = [
  "luuquan232003@gmail.com",
  "luuquankarate@gmail.com",
];

async function sendNewRequestEmail(requestData) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log("SMTP not configured, skipping email notification");
    return;
  }
  try {
    const mailOptions = {
      from: `"Karate License System" <${process.env.SMTP_USER}>`,
      to: SUPER_ADMIN_EMAILS.join(","),
      subject: `🔔 Yêu cầu hỗ trợ mới: ${requestData.requestType}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background: #0f172a; color: #f1f5f9; border-radius: 12px;">
          <h2 style="color: #3b82f6; margin-bottom: 20px;">🥋 Karate License - Yêu cầu hỗ trợ mới</h2>
          <div style="background: #1e293b; padding: 16px; border-radius: 8px; margin-bottom: 16px;">
            <p style="margin: 8px 0;"><strong style="color: #94a3b8;">Loại yêu cầu:</strong> <span style="color: #f59e0b;">${
              requestData.requestType
            }</span></p>
            <p style="margin: 8px 0;"><strong style="color: #94a3b8;">License Key:</strong> <code style="background: #334155; padding: 2px 8px; border-radius: 4px; color: #e2e8f0;">${
              requestData.key || "N/A"
            }</code></p>
            <p style="margin: 8px 0;"><strong style="color: #94a3b8;">Machine ID:</strong> <code style="background: #334155; padding: 2px 8px; border-radius: 4px; color: #e2e8f0;">${
              requestData.machineId
            }</code></p>
            <p style="margin: 8px 0;"><strong style="color: #94a3b8;">Liên hệ:</strong> ${
              requestData.contactInfo || "Không có"
            }</p>
            <p style="margin: 8px 0;"><strong style="color: #94a3b8;">Tin nhắn:</strong> ${
              requestData.message || "Không có"
            }</p>
          </div>
          <a href="https://103.82.194.186.nip.io/requests" style="display: inline-block; background: #3b82f6; color: white; padding: 10px 24px; border-radius: 8px; text-decoration: none; font-weight: bold;">Xem trên Admin Panel →</a>
          <p style="color: #64748b; font-size: 12px; margin-top: 20px;">Email tự động từ Karate License Server</p>
        </div>
      `,
    };
    await transporter.sendMail(mailOptions);
    console.log("Email notification sent to super admins");
  } catch (err) {
    console.error("Failed to send email notification:", err.message);
  }
}

// --- Middleware ---
// Global limiter: 5000 req / 15 phút / IP (đủ cho nhiều client hợp lệ)
const limiter = rateLimit({
  windowMs: parseInt(process.env.WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.MAX_REQUESTS) || 5000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Quá nhiều yêu cầu, vui lòng thử lại sau.",
  },
  // Dùng IP thực từ reverse proxy (nginx)
  keyGenerator: (req) =>
    req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.ip,
});

// Login limiter riêng: tối đa 20 lần / 15 phút / IP (chống brute-force)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Quá nhiều lần đăng nhập thất bại, vui lòng thử lại sau 15 phút.",
  },
  keyGenerator: (req) =>
    req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.ip,
  skipSuccessfulRequests: true, // Không đếm những lần login thành công
});

app.use(limiter);
app.use(cors({ origin: "*" }));
app.use(morgan("combined"));
app.use(bodyParser.json({ limit: "50mb" }));
app.use(bodyParser.urlencoded({ extended: true, limit: "50mb" }));

// --- Auth Middleware ---
const authMiddleware = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, message: "Phiên làm việc đã hết hạn. Vui lòng đăng nhập lại!" });
  }

  const token = authHeader.slice("Bearer ".length);
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ success: false, message: "Phiên làm việc không hợp lệ hoặc đã hết hạn" });
    req.user = user;
    next();
  });
};

// Desktop cloud writes use the customer's active license as a scoped
// credential. The machine must already be activated through /api/license/verify;
// this middleware never activates a new machine as a side effect.
const isPermanentOrAdminLicense = (license) => {
  if (!license) return false;
  const expiryYear = license.expiry_date ? new Date(license.expiry_date).getFullYear() : 0;
  const clientName = String(license.client_name || "").trim().toLowerCase();
  return expiryYear > 2099 || clientName === "admin";
};

const hasSmartScheduleAccess = (license) =>
  Boolean(license?.smart_schedule_enabled) || isPermanentOrAdminLicense(license);

const cloudLicenseMiddleware = async (req, res, next) => {
  const licenseKey = String(req.headers["x-k-sport-license"] || "").trim();
  const machineId = String(req.headers["x-k-sport-machine"] || "").trim();
  if (!licenseKey || !machineId) {
    return res.status(401).json({ success: false, message: "Cloud sync yêu cầu license và Machine ID" });
  }
  if (licenseKey.length > 4096 || machineId.length > 255) {
    return res.status(400).json({ success: false, message: "Thông tin xác thực Cloud không hợp lệ" });
  }

  try {
    const result = await pool.query(
      `SELECT id, activated_machines, smart_schedule_enabled, expiry_date, client_name, key, raw_key
       FROM licenses
       WHERE (key = $1 OR raw_key = $1)
         AND status = 'active'
         AND expiry_date > NOW()
       LIMIT 1`,
      [licenseKey]
    );
    const license = result.rows[0];
    if (!license || !(license.activated_machines || []).includes(machineId)) {
      return res.status(403).json({ success: false, message: "License hoặc Machine ID không có quyền Cloud sync" });
    }
    req.cloudLicense = {
      id: license.id,
      machineId,
      activatedMachines: license.activated_machines || [],
      smartScheduleEnabled: hasSmartScheduleAccess(license),
      licenseKey: license.raw_key || license.key,
    };
    return next();
  } catch (err) {
    console.error("Cloud license authentication error:", err);
    return res.status(500).json({ success: false, message: "Không thể xác thực Cloud sync" });
  }
};

const normalizeAthleteProfileValue = (value) => String(value || "")
  .trim()
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/[đĐ]/g, "d")
  .toLowerCase()
  .replace(/\s+/g, " ");

// Resolve imported rows to durable K-SPORT athlete IDs.  A row without an ID
// is only auto-matched when its name, birth information and gender identify
// exactly one existing profile. Ambiguous rows are returned for Admin review;
// they are never silently merged.
app.post("/api/athlete-profiles/resolve", cloudLicenseMiddleware, async (req, res) => {
  const entries = Array.isArray(req.body?.athletes) ? req.body.athletes.slice(0, 2000) : [];
  if (!entries.length) return res.status(400).json({ success: false, message: "Cần có danh sách VĐV để đối chiếu" });

  try {
    const items = [];
    for (let index = 0; index < entries.length; index += 1) {
      const source = entries[index] || {};
      const athleteId = String(source.athleteId || "").trim();
      const name = String(source.name || "").trim().slice(0, 200);
      const normalizedName = normalizeAthleteProfileValue(name);
      const birthDate = String(source.birthDate || "").trim().slice(0, 20) || null;
      const birthYear = Number.isInteger(Number(source.birthYear)) ? Number(source.birthYear) : null;
      const gender = normalizeAthleteProfileValue(source.gender).slice(0, 20) || null;
      const club = String(source.club || "").trim().slice(0, 240) || null;
      if (!normalizedName) {
        items.push({ index, status: "invalid", message: "Thiếu họ tên VĐV" });
        continue;
      }

      if (athleteId) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(athleteId)) {
          items.push({ index, status: "needs_review", message: "Mã VĐV K-SPORT không hợp lệ" });
          continue;
        }
        const existing = await pool.query(
          "SELECT athlete_id FROM athlete_profiles WHERE athlete_id=$1 AND owner_license_id=$2 LIMIT 1",
          [athleteId, req.cloudLicense.id],
        );
        if (!existing.rowCount) {
          await pool.query(
            `INSERT INTO athlete_profiles (athlete_id, owner_license_id, display_name, normalized_name, birth_date, birth_year, gender, club_name)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [athleteId, req.cloudLicense.id, name, normalizedName, birthDate, birthYear, gender, club],
          );
        }
        const countryCode = String(source.country || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "VDV";
        const athleteCode = `${countryCode}-${crypto.createHash("sha256").update(`athlete\u001f${athleteId}`).digest("hex").slice(0, 8).toUpperCase()}`;
        items.push({ index, status: "known", athleteId, athleteCode });
        continue;
      }

      if (!birthDate && !birthYear) {
        items.push({ index, status: "needs_review", message: "Thiếu ngày hoặc năm sinh để tạo/gộp hồ sơ an toàn" });
        continue;
      }
      const matches = await pool.query(
        `SELECT athlete_id FROM athlete_profiles
         WHERE owner_license_id=$1 AND normalized_name=$2
           AND COALESCE(birth_date, '')=COALESCE($3, '')
           AND COALESCE(birth_year, 0)=COALESCE($4, 0)
           AND COALESCE(gender, '')=COALESCE($5, '')`,
        [req.cloudLicense.id, normalizedName, birthDate, birthYear, gender],
      );
      if (matches.rowCount > 1) {
        items.push({ index, status: "needs_review", message: "Có nhiều hồ sơ trùng thông tin nhận dạng" });
        continue;
      }
      const resolvedId = matches.rowCount ? matches.rows[0].athlete_id : crypto.randomUUID();
      if (!matches.rowCount) {
        await pool.query(
          `INSERT INTO athlete_profiles (athlete_id, owner_license_id, display_name, normalized_name, birth_date, birth_year, gender, club_name)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [resolvedId, req.cloudLicense.id, name, normalizedName, birthDate, birthYear, gender, club],
        );
      }
      const countryCode = String(source.country || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "VDV";
      const athleteCode = `${countryCode}-${crypto.createHash("sha256").update(`athlete\u001f${resolvedId}`).digest("hex").slice(0, 8).toUpperCase()}`;
      items.push({ index, status: matches.rowCount ? "matched" : "created", athleteId: resolvedId, athleteCode });
    }
    return res.json({ success: true, items });
  } catch (err) {
    console.error("Athlete profile resolution error:", err);
    return res.status(500).json({ success: false, message: "Không thể đối chiếu hồ sơ VĐV" });
  }
});
// --- Auth Routes ---
// Google Auth Route (Updated to accept Access Token)

app.post("/auth/google", async (req, res) => {
  const { token } = req.body;
  console.log(
    "Received Auth Request (Access Token):",
    token.substring(0, 10) + "..."
  );

  try {
    // Verify Access Token via Google UserInfo API
    const googleRes = await axios.get(
      "https://www.googleapis.com/oauth2/v3/userinfo",
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    const { email, name, picture } = googleRes.data;
    console.log("Verified Email:", email);

    // Check whitelist
    const result = await pool.query(
      "SELECT * FROM admin_users WHERE email = $1",
      [email]
    );
    console.log("Whitelist check result:", result.rows.length);

    if (result.rows.length > 0) {
      const user = result.rows[0];
      const accessToken = jwt.sign(
        { email: user.email, name: user.name },
        JWT_SECRET,
        { expiresIn: "24h" }
      );
      res.json({
        success: true,
        token: accessToken,
        user: { email: user.email, name: user.name, picture: picture },
      });
    } else {
      console.log("Email not in whitelist");
      res.json({
        success: false,
        message: "Email không có quyền truy cập hệ thống",
      });
    }
  } catch (error) {
    console.error("Auth Error Full:", error.response?.data || error.message);
    res.status(401).json({
      success: false,
      message: "Xác thực thất bại: Token không hợp lệ",
    });
  }
});

// Account Login Route
app.post("/auth/login", loginLimiter, async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.json({
      success: false,
      message: "Vui lòng nhập tên đăng nhập và mật khẩu",
    });
  }

  try {
    const result = await pool.query(
      "SELECT * FROM admin_accounts WHERE username = $1",
      [username]
    );

    if (result.rows.length === 0) {
      return res.json({
        success: false,
        message: "Tên đăng nhập hoặc mật khẩu không đúng",
      });
    }

    const account = result.rows[0];
    const isPasswordValid = await bcrypt.compare(
      password,
      account.password_hash
    );

    if (!isPasswordValid) {
      return res.json({
        success: false,
        message: "Tên đăng nhập hoặc mật khẩu không đúng",
      });
    }

    const accessToken = jwt.sign(
      {
        username: account.username,
        name: account.display_name,
        loginType: "account",
      },
      JWT_SECRET,
      { expiresIn: "24h" }
    );

    res.json({
      success: true,
      token: accessToken,
      user: {
        username: account.username,
        name: account.display_name,
        loginType: "account",
      },
    });
  } catch (error) {
    console.error("Account Login Error:", error);
    res.status(500).json({ success: false, message: "Lỗi đăng nhập" });
  }
});

// Change Password Route
app.post("/auth/change-password", authMiddleware, async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.json({
      success: false,
      message: "Vui lòng nhập đầy đủ thông tin",
    });
  }

  if (newPassword.length < 6) {
    return res.json({
      success: false,
      message: "Mật khẩu mới phải có ít nhất 6 ký tự",
    });
  }

  try {
    const username = req.user?.username;
    if (!username) {
      return res.json({
        success: false,
        message: "Chỉ tài khoản đăng nhập bằng account mới đổi được mật khẩu",
      });
    }

    const result = await pool.query(
      "SELECT * FROM admin_accounts WHERE username = $1",
      [username]
    );

    if (result.rows.length === 0) {
      return res.json({ success: false, message: "Tài khoản không tồn tại" });
    }

    const isPasswordValid = await bcrypt.compare(
      currentPassword,
      result.rows[0].password_hash
    );
    if (!isPasswordValid) {
      return res.json({
        success: false,
        message: "Mật khẩu hiện tại không đúng",
      });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      "UPDATE admin_accounts SET password_hash = $1 WHERE username = $2",
      [newHash, username]
    );

    res.json({ success: true, message: "Đổi mật khẩu thành công" });
  } catch (error) {
    console.error("Change Password Error:", error);
    res.status(500).json({ success: false, message: "Lỗi đổi mật khẩu" });
  }
});

// --- Admin Management Routes ---
app.get("/api/admin/users", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM admin_users ORDER BY created_at DESC"
    );
    res.json({ success: true, users: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post("/api/admin/users", authMiddleware, async (req, res) => {
  const { email, name } = req.body;
  try {
    await pool.query("INSERT INTO admin_users (email, name) VALUES ($1, $2)", [
      email,
      name || "Admin",
    ]);
    res.json({ success: true, message: "Đã thêm admin mới" });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Lỗi thêm admin (có thể email đã tồn tại)",
    });
  }
});

app.delete("/api/admin/users/:email", authMiddleware, async (req, res) => {
  const { email } = req.params;
  // Prevent deleting self (simple check, better done on client too)
  if (req.user && req.user.email === email) {
    return res
      .status(400)
      .json({ success: false, message: "Không thể tự xoá chính mình" });
  }

  try {
    await pool.query("DELETE FROM admin_users WHERE email = $1", [email]);
    res.json({ success: true, message: "Đã xoá quyền admin" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- Stats Routes ---
app.get("/api/stats/dashboard", authMiddleware, async (req, res) => {
  try {
    const totalRes = await pool.query("SELECT COUNT(*) FROM licenses");
    const activeRes = await pool.query(
      "SELECT COUNT(*) FROM licenses WHERE status = 'active' AND expiry_date > NOW()"
    );
    const expiredRes = await pool.query(
      "SELECT COUNT(*) FROM licenses WHERE status = 'active' AND expiry_date <= NOW()"
    );
    const typeRes = await pool.query(
      "SELECT type as name, COUNT(*) as count FROM licenses GROUP BY type"
    );
    const paymentSummaryRes = await pool.query(`
      SELECT
        COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_orders,
        COUNT(*) FILTER (WHERE status <> 'paid')::int AS pending_orders,
        COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'paid'), 0)::bigint AS revenue_vnd,
        COALESCE(SUM(amount_vnd) FILTER (WHERE status = 'paid' AND paid_at >= NOW() - INTERVAL '30 days'), 0)::bigint AS revenue_30d_vnd
      FROM payment_orders
    `);
    const dailyRevenueRes = await pool.query(`
      SELECT
        TO_CHAR(day::date, 'DD/MM') AS day,
        COALESCE(SUM(po.amount_vnd) FILTER (WHERE po.status = 'paid'), 0)::bigint AS revenue_vnd,
        COUNT(po.id) FILTER (WHERE po.status = 'paid')::int AS paid_orders
      FROM generate_series(
        CURRENT_DATE - INTERVAL '13 days',
        CURRENT_DATE,
        INTERVAL '1 day'
      ) AS day
      LEFT JOIN payment_orders po
        ON DATE(po.paid_at) = day::date
      GROUP BY day
      ORDER BY day
    `);
    const planRevenueRes = await pool.query(`
      SELECT
        COALESCE(plan_name, 'Không rõ') AS name,
        COUNT(*)::int AS count,
        COALESCE(SUM(amount_vnd), 0)::bigint AS revenue_vnd
      FROM payment_orders
      WHERE status = 'paid'
      GROUP BY plan_name
      ORDER BY revenue_vnd DESC
      LIMIT 8
    `);

    // Real pending request count
    let pendingCount = 0;
    try {
      const pendingRes = await pool.query(
        "SELECT COUNT(*) FROM license_requests WHERE status = 'pending'"
      );
      pendingCount = parseInt(pendingRes.rows[0].count);
    } catch (e) {
      /* table may not exist yet */
    }

    res.json({
      success: true,
      stats: {
        totalLicenses: parseInt(totalRes.rows[0].count),
        activeLicenses: parseInt(activeRes.rows[0].count),
        expiredLicenses: parseInt(expiredRes.rows[0].count),
        requestsPending: pendingCount,
        licensesByType: typeRes.rows,
        payments: paymentSummaryRes.rows[0] || {
          total_orders: 0,
          paid_orders: 0,
          pending_orders: 0,
          revenue_vnd: 0,
          revenue_30d_vnd: 0,
        },
        dailyRevenue: dailyRevenueRes.rows,
        revenueByPlan: planRevenueRes.rows,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Pending request count endpoint (for sidebar badge polling)
app.get(
  "/api/license/requests/pending-count",
  authMiddleware,
  async (req, res) => {
    try {
      const result = await pool.query(
        "SELECT COUNT(*) FROM license_requests WHERE status = 'pending'"
      );
      res.json({ success: true, count: parseInt(result.rows[0].count) });
    } catch (err) {
      res.json({ success: true, count: 0 });
    }
  }
);

// Public pricing for website/client app
app.get("/api/public/pricing", async (req, res) => {
  try {
    const plans = await pool.query(
      "SELECT * FROM pricing_plans WHERE is_active = TRUE ORDER BY sort_order ASC, price_vnd ASC"
    );
    const settings = await pool.query(
      "SELECT bank_id, account_no, account_name, qr_template, qr_image_url, instructions, contact_phone, contact_email FROM payment_settings WHERE id = 'default'"
    );
    res.json({
      success: true,
      plans: plans.rows,
      paymentSettings: settings.rows[0] || null,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const licenseManagerPasscodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Đã vượt quá số lần thử passcode. Vui lòng thử lại sau 15 phút." },
});

app.get("/api/license-manager/passcode/status", authMiddleware, async (_req, res) => {
  try {
    const result = await pool.query("SELECT 1 FROM license_manager_passcode WHERE id = 'default' LIMIT 1");
    res.json({ success: true, configured: result.rowCount > 0 });
  } catch (err) {
    console.error("License manager passcode status error:", err);
    res.status(500).json({ success: false, message: "Không thể kiểm tra trạng thái passcode." });
  }
});

app.post("/api/license-manager/passcode/setup", authMiddleware, licenseManagerPasscodeLimiter, async (req, res) => {
  const passcode = String(req.body?.passcode || "");
  const confirmation = String(req.body?.confirmation || "");
  if (!/^\d{6}$/.test(passcode) || passcode !== confirmation) {
    return res.status(400).json({ success: false, message: "Passcode phải gồm đúng 6 chữ số và khớp xác nhận." });
  }
  try {
    const hash = await bcrypt.hash(passcode, 12);
    const createdBy = req.user?.username || req.user?.email || null;
    const result = await pool.query(
      `INSERT INTO license_manager_passcode (id, passcode_hash, created_by)
       VALUES ('default', $1, $2)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [hash, createdBy]
    );
    if (!result.rowCount) {
      return res.status(409).json({ success: false, message: "Passcode đã được thiết lập. Hãy nhập passcode để tiếp tục." });
    }
    res.status(201).json({ success: true });
  } catch (err) {
    console.error("License manager passcode setup error:", err);
    res.status(500).json({ success: false, message: "Không thể lưu passcode." });
  }
});

app.post("/api/license-manager/passcode/verify", authMiddleware, licenseManagerPasscodeLimiter, async (req, res) => {
  const passcode = String(req.body?.passcode || "");
  if (!/^\d{6}$/.test(passcode)) {
    return res.status(400).json({ success: false, message: "Passcode phải gồm đúng 6 chữ số." });
  }
  try {
    const result = await pool.query("SELECT passcode_hash FROM license_manager_passcode WHERE id = 'default' LIMIT 1");
    if (!result.rowCount) return res.status(409).json({ success: false, message: "Passcode chưa được thiết lập." });
    if (!(await bcrypt.compare(passcode, result.rows[0].passcode_hash))) {
      return res.status(401).json({ success: false, message: "Passcode không chính xác." });
    }
    res.json({ success: true });
  } catch (err) {
    console.error("License manager passcode verify error:", err);
    res.status(500).json({ success: false, message: "Không thể xác thực passcode." });
  }
});

app.post("/api/payment/orders", async (req, res) => {
  const {
    planId,
    machineId,
    customerName,
    customerPhone,
    customerEmail,
    note,
    includeSmartSchedule = false,
    orderKind = "new_license",
    targetLicenseKey = "",
  } = req.body;

  if (!planId || !machineId) {
    return res
      .status(400)
      .json({ success: false, message: "Thiếu gói hoặc Machine ID" });
  }

  try {
    const planRes = await pool.query(
      "SELECT * FROM pricing_plans WHERE id = $1 AND is_active = TRUE",
      [planId]
    );
    if (planRes.rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Gói thanh toán không tồn tại" });
    }

    const plan = planRes.rows[0];
    const isAddonOrder = orderKind === "addon_smart_schedule" || plan.id === "smart_schedule_addon";
    let resolvedTargetKey = String(targetLicenseKey || "").trim() || null;
    let resolvedOrderKind = isAddonOrder ? "addon_smart_schedule" : (includeSmartSchedule ? "bundle_smart_schedule" : "new_license");
    let resolvedPlanName = plan.name;
    let resolvedAmount = Number(plan.price_vnd) || 0;
    let resolvedIncludeSmart = Boolean(includeSmartSchedule) || isAddonOrder;

    if (isAddonOrder) {
      if (!resolvedTargetKey) {
        return res.status(400).json({ success: false, message: "Thiếu License Key hiện tại để nâng cấp Smart Schedule Pro" });
      }
      const licRes = await pool.query(
        "SELECT id, key, raw_key, status, expiry_date, activated_machines, smart_schedule_enabled FROM licenses WHERE key = $1 OR raw_key = $1 LIMIT 1",
        [resolvedTargetKey]
      );
      const existingLic = licRes.rows[0];
      if (!existingLic || existingLic.status !== "active" || new Date() > new Date(existingLic.expiry_date)) {
        return res.status(400).json({ success: false, message: "License hiện tại không hợp lệ hoặc đã hết hạn" });
      }
      if (!(existingLic.activated_machines || []).includes(machineId)) {
        return res.status(403).json({ success: false, message: "Machine ID không khớp với License hiện tại" });
      }
      if (existingLic.smart_schedule_enabled) {
        return res.status(400).json({ success: false, message: "License này đã kích hoạt Smart Schedule Pro rồi" });
      }
      resolvedTargetKey = existingLic.raw_key || existingLic.key;
      resolvedPlanName = "Nâng cấp Smart Schedule Pro (100K)";
      resolvedAmount = Number(plan.price_vnd) || 100000;
    } else if (includeSmartSchedule) {
      resolvedPlanName = `${plan.name} + Smart Schedule Pro`;
      resolvedAmount = resolvedAmount + 100000;
    }

    const orderCode = `KSP${Date.now().toString(36).toUpperCase()}`;
    const orderRes = await pool.query(
      `
        INSERT INTO payment_orders
          (order_code, plan_id, plan_name, license_type, duration_days, max_machines, amount_vnd,
           machine_id, customer_name, customer_phone, customer_email, note,
           order_kind, target_license_key, include_smart_schedule)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        RETURNING *;
      `,
      [
        orderCode,
        plan.id,
        resolvedPlanName,
        plan.license_type,
        plan.duration_days,
        plan.max_machines,
        resolvedAmount,
        machineId,
        customerName || null,
        customerPhone || null,
        customerEmail || null,
        note || null,
        resolvedOrderKind,
        resolvedTargetKey,
        resolvedIncludeSmart,
      ]
    );

    const settingsRes = await pool.query(
      "SELECT * FROM payment_settings WHERE id = 'default'"
    );
    const order = orderRes.rows[0];
    const qrUrl = buildVietQrUrl(settingsRes.rows[0], order);

    res.json({ success: true, order, qrUrl, paymentSettings: settingsRes.rows[0] });
  } catch (err) {
    console.error("Create payment order error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/api/payment/orders/:orderCode", async (req, res) => {
  const { machineId } = req.query;
  try {
    const result = await pool.query(
      `SELECT po.order_code, po.status, po.license_key, po.amount_vnd, po.plan_name, po.machine_id, po.paid_at,
              po.order_kind, po.target_license_key, po.include_smart_schedule,
              COALESCE(l.smart_schedule_enabled, FALSE) AS smart_schedule_enabled
       FROM payment_orders po
       LEFT JOIN licenses l ON l.key = COALESCE(po.license_key, po.target_license_key) OR l.raw_key = COALESCE(po.license_key, po.target_license_key)
       WHERE po.order_code = $1`,
      [req.params.orderCode]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn" });
    }
    const order = result.rows[0];
    if (machineId && order.machine_id !== machineId) {
      return res.status(403).json({ success: false, message: "Machine ID không khớp" });
    }
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/api/admin/pricing", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM pricing_plans ORDER BY sort_order ASC, price_vnd ASC"
    );
    res.json({ success: true, plans: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put("/api/admin/pricing", authMiddleware, async (req, res) => {
  const { plans } = req.body;
  if (!Array.isArray(plans)) {
    return res.status(400).json({ success: false, message: "Dữ liệu không hợp lệ" });
  }

  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    for (const plan of plans) {
      await clientDb.query(
        `
          INSERT INTO pricing_plans
            (id, name, description, license_type, duration_days, max_machines, price_vnd, features, is_active, sort_order, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            description = EXCLUDED.description,
            license_type = EXCLUDED.license_type,
            duration_days = EXCLUDED.duration_days,
            max_machines = EXCLUDED.max_machines,
            price_vnd = EXCLUDED.price_vnd,
            features = EXCLUDED.features,
            is_active = EXCLUDED.is_active,
            sort_order = EXCLUDED.sort_order,
            updated_at = NOW();
        `,
        [
          plan.id,
          plan.name,
          plan.description || null,
          plan.license_type,
          parseInt(plan.duration_days) || 30,
          parseInt(plan.max_machines) || 1,
          parseInt(plan.price_vnd) || 0,
          Array.isArray(plan.features)
            ? plan.features
            : String(plan.features || "")
                .split("\n")
                .map((item) => item.trim())
                .filter(Boolean),
          plan.is_active !== false,
          parseInt(plan.sort_order) || 0,
        ]
      );
    }
    await clientDb.query("COMMIT");
    res.json({ success: true });
  } catch (err) {
    await clientDb.query("ROLLBACK");
    res.status(500).json({ success: false, message: err.message });
  } finally {
    clientDb.release();
  }
});

app.delete("/api/admin/pricing/:id", authMiddleware, async (req, res) => {
  try {
    await pool.query("DELETE FROM pricing_plans WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/api/admin/payment-settings", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM payment_settings WHERE id = 'default'"
    );
    res.json({ success: true, settings: result.rows[0] || null });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put("/api/admin/payment-settings", authMiddleware, async (req, res) => {
  const {
    bank_id,
    account_no,
    account_name,
    qr_template,
    qr_image_url,
    instructions,
    contact_phone,
    contact_email,
  } = req.body;

  try {
    const result = await pool.query(
      `
        INSERT INTO payment_settings
          (id, bank_id, account_no, account_name, qr_template, qr_image_url, instructions, contact_phone, contact_email, updated_at)
        VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8, NOW())
        ON CONFLICT (id) DO UPDATE SET
          bank_id = EXCLUDED.bank_id,
          account_no = EXCLUDED.account_no,
          account_name = EXCLUDED.account_name,
          qr_template = EXCLUDED.qr_template,
          qr_image_url = EXCLUDED.qr_image_url,
          instructions = EXCLUDED.instructions,
          contact_phone = EXCLUDED.contact_phone,
          contact_email = EXCLUDED.contact_email,
          updated_at = NOW()
        RETURNING *;
      `,
      [
        bank_id || null,
        account_no || null,
        account_name || null,
        qr_template || "compact2",
        qr_image_url || null,
        instructions || null,
        contact_phone || null,
        contact_email || null,
      ]
    );
    res.json({ success: true, settings: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/api/admin/payment-orders", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM payment_orders ORDER BY created_at DESC LIMIT 200"
    );
    res.json({ success: true, orders: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put("/api/admin/payment-orders/:id", authMiddleware, async (req, res) => {
  const {
    customer_name,
    customer_phone,
    customer_email,
    amount_vnd,
    plan_name,
    note,
  } = req.body;

  try {
    const result = await pool.query(
      `
        UPDATE payment_orders
        SET customer_name = $1,
            customer_phone = $2,
            customer_email = $3,
            amount_vnd = $4,
            plan_name = $5,
            note = $6
        WHERE id = $7
        RETURNING *;
      `,
      [
        customer_name || null,
        customer_phone || null,
        customer_email || null,
        parseInt(amount_vnd) || 0,
        plan_name || "",
        note || null,
        req.params.id,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn" });
    }

    res.json({ success: true, order: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete("/api/admin/payment-orders/:id", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "DELETE FROM payment_orders WHERE id = $1 RETURNING id",
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn" });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post("/api/admin/payment-orders/:id/mark-paid", authMiddleware, async (req, res) => {
  const { adminNote } = req.body;
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const orderRes = await clientDb.query(
      "SELECT * FROM payment_orders WHERE id = $1 FOR UPDATE",
      [req.params.id]
    );
    if (orderRes.rows.length === 0) {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn" });
    }

    const order = orderRes.rows[0];
    if (order.status === "paid" && order.license_key) {
      await clientDb.query("COMMIT");
      return res.json({ success: true, order });
    }

    let license;
    if (order.order_kind === "addon_smart_schedule" && order.target_license_key) {
      const upgraded = await clientDb.query(
        `
          UPDATE licenses
          SET smart_schedule_enabled = TRUE,
              smart_schedule_activated_at = COALESCE(smart_schedule_activated_at, NOW())
          WHERE key = $1 OR raw_key = $1
          RETURNING *;
        `,
        [order.target_license_key]
      );
      if (!upgraded.rows[0]) {
        await clientDb.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Không tìm thấy License gốc để nâng cấp Smart Schedule Pro" });
      }
      const row = upgraded.rows[0];
      license = {
        key: row.key,
        raw: row.raw_key,
        type: row.type,
        clientName: row.client_name,
        expiryDate: row.expiry_date,
        maxMachines: row.max_machines,
        smartScheduleEnabled: true,
      };
    } else {
      license = await createLicenseRecord(
        {
          type: order.license_type,
          days: order.duration_days,
          maxMachines: order.max_machines,
          clientName: order.customer_name || order.order_code,
          clientPhone: order.customer_phone,
          clientEmail: order.customer_email,
          notes: `Paid order ${order.order_code}${adminNote ? ` - ${adminNote}` : ""}`,
          smartScheduleEnabled: Boolean(order.include_smart_schedule),
        },
        clientDb
      );
    }

    const updateRes = await clientDb.query(
      `
        UPDATE payment_orders
        SET status = 'paid', paid_at = NOW(), license_key = $1, admin_note = $2
        WHERE id = $3
        RETURNING *;
      `,
      [license.raw || license.key, adminNote || null, order.id]
    );
    await clientDb.query("COMMIT");
    res.json({ success: true, order: updateRes.rows[0], license });
  } catch (err) {
    await clientDb.query("ROLLBACK");
    console.error("Mark paid error:", err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    clientDb.release();
  }
});

// Serve Admin Web
const path = require("path");
app.use(express.static(path.join(__dirname, "../admin-web/dist")));

// --- Routes ---

app.get("/", (req, res) => {
  res.send("Karate License Server (PostgreSQL) is RUNNING");
});

/**
 * CREATE LICENSE (Admin Only)
 */
app.post("/api/license/create", authMiddleware, async (req, res) => {
  try {
    const {
      type,
      days,
      maxMachines,
      clientName,
      clientPhone,
      clientEmail,
      notes,
      smartScheduleEnabled = false,
    } = req.body;

    const duration = parseInt(days) || 30;
    const machines = parseInt(maxMachines) || 1;
    const licenseType = type || "trial";
    const client = clientName || "Unknown";
    const phone = clientPhone || null;
    const email = clientEmail || null;
    const note = notes || null;

    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + duration);

    // Generate License Data
    const licenseId = crypto.randomUUID();
    const licenseDataContent = {
      id: licenseId, // Random ID first to ensure unique prefix
      v: 2,
      t: licenseType,
      o: client,
      c: new Date().toISOString(),
      e: expiryDate.toISOString(),
      mm: machines,
      tmids: [],
      kv: 1,
    };

    const rawKey = Buffer.from(JSON.stringify(licenseDataContent)).toString(
      "base64"
    );

    // Format Key: KRT-T-XXXXX-XXXXX
    const prefix = licenseType.charAt(0).toUpperCase();
    const chunks = rawKey.match(/.{1,5}/g) || [];
    const formattedKey = `KRT-${prefix}-${chunks.slice(0, 5).join("-")}`;

    const query = `
      INSERT INTO licenses (id, key, raw_key, type, client_name, client_phone, client_email, notes, expiry_date, max_machines, status, smart_schedule_enabled, smart_schedule_activated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, CASE WHEN $11 THEN NOW() ELSE NULL END)
      RETURNING *;
    `;

    const result = await pool.query(query, [
      licenseId,
      formattedKey,
      rawKey,
      licenseType,
      client,
      phone,
      email,
      note,
      expiryDate,
      machines,
      Boolean(smartScheduleEnabled),
    ]);

    const newLicense = result.rows[0];

    // Convert DB structure to API response structure (to support existing client)
    const responseLicense = {
      key: newLicense.key,
      raw: newLicense.raw_key,
      type: newLicense.type,
      clientName: newLicense.client_name,
      expiryDate: newLicense.expiry_date,
      maxMachines: newLicense.max_machines,
      smartScheduleEnabled: Boolean(newLicense.smart_schedule_enabled),
    };

    res.json({ success: true, license: responseLicense });
  } catch (err) {
    console.error("Create License Error:", err); // Improved logging
    res
      .status(500)
      .json({ success: false, message: "Lỗi Server: " + err.message });
  }
});

/**
 * VERIFY LICENSE (Client App)
 */
app.post("/api/license/verify", async (req, res) => {
  const { key, machineId } = req.body;

  if (!key || !machineId) {
    return res
      .status(400)
      .json({ success: false, message: "Thiếu thông tin key hoặc machineId" });
  }

  // Find License
  const query = `SELECT * FROM licenses WHERE key = $1 OR raw_key = $1`;

  try {
    const result = await pool.query(query, [key]);

    if (result.rows.length === 0) {
      return res.json({
        success: false,
        valid: false,
        message: "License không tồn tại",
      });
    }

    const license = result.rows[0];

    // Check Status
    if (license.status !== "active") {
      return res.json({
        success: false,
        valid: false,
        message: "License đã bị vô hiệu hóa/thu hồi",
      });
    }

    // Check Expiry
    if (new Date() > new Date(license.expiry_date)) {
      return res.json({
        success: false,
        valid: false,
        message: "License đã hết hạn",
        expired: true,
      });
    }

    // Check Machine ID
    const activatedMachines = license.activated_machines || [];
    const isActivated = activatedMachines.includes(machineId);

    if (isActivated) {
      return res.json({
        success: true,
        valid: true,
        message: "License hợp lệ",
        data: {
          type: license.type,
          clientName: license.client_name,
          expiryDate: license.expiry_date,
          maxMachines: license.max_machines,
          smartScheduleEnabled: hasSmartScheduleAccess(license),
        },
      });
    }

    // Check Limit & Activate New Machine
    if (activatedMachines.length < license.max_machines) {
      const updateQuery = `
        UPDATE licenses 
        SET activated_machines = array_append(activated_machines, $1)
        WHERE id = $2
        RETURNING *;
      `;
      const updateResult = await pool.query(updateQuery, [
        machineId,
        license.id,
      ]);
      const updatedLicense = updateResult.rows[0];

      return res.json({
        success: true,
        valid: true,
        message: "Kích hoạt thành công thiết bị mới",
        data: {
          type: updatedLicense.type,
          clientName: updatedLicense.client_name,
          expiryDate: updatedLicense.expiry_date,
          maxMachines: updatedLicense.max_machines,
          smartScheduleEnabled: hasSmartScheduleAccess(updatedLicense),
        },
      });
    } else {
      return res.json({
        success: false,
        valid: false,
        message: `Đã đạt giới hạn số máy (${license.max_machines})`,
      });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Lỗi xác thực license" });
  }
});

/**
 * LIST LICENSES (Admin)
 */
app.get("/api/license/list", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `
        SELECT
          l.*,
          po.order_code AS payment_order_code,
          po.customer_name AS payment_customer_name,
          po.customer_phone AS payment_customer_phone,
          po.customer_email AS payment_customer_email,
          po.plan_name AS payment_plan_name,
          po.amount_vnd AS payment_amount_vnd,
          po.created_at AS payment_created_at,
          po.paid_at AS payment_paid_at
        FROM licenses l
        LEFT JOIN payment_orders po
          ON po.license_key = l.raw_key OR po.license_key = l.key
        ORDER BY l.created_at DESC
      `
    );
    res.json({
      success: true,
      count: result.rows.length,
      licenses: result.rows,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * RESET MACHINES (Admin)
 */
app.post("/api/license/reset", authMiddleware, async (req, res) => {
  const { secret, key } = req.body;

  try {
    const result = await pool.query(
      "UPDATE licenses SET activated_machines = '{}' WHERE key = $1 OR raw_key = $1 RETURNING *",
      [key]
    );

    if (result.rowCount > 0) {
      res.json({ success: true, message: "Đã reset danh sách máy" });
    } else {
      res
        .status(404)
        .json({ success: false, message: "License không tìm thấy" });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * REVOKE LICENSE
 */
app.post("/api/license/revoke", authMiddleware, async (req, res) => {
  const { secret, key } = req.body;

  try {
    const result = await pool.query(
      "UPDATE licenses SET status = 'revoked' WHERE key = $1 OR raw_key = $1 RETURNING *",
      [key]
    );
    if (result.rowCount > 0) {
      res.json({ success: true, message: "Đã thu hồi license" });
    } else {
      res.status(404).json({ success: false });
    }
  } catch (err) {
    res.status(500).json({ success: false });
  }
});

/**
 * DELETE LICENSE (Admin)
 */
app.delete("/api/license/:id", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "DELETE FROM licenses WHERE id = $1 RETURNING id",
      [req.params.id]
    );
    if (result.rowCount > 0) {
      res.json({ success: true, message: "Đã xóa license khỏi database" });
    } else {
      res
        .status(404)
        .json({ success: false, message: "License không tìm thấy" });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * EXTEND LICENSE
 */
app.post("/api/license/extend", authMiddleware, async (req, res) => {
  const { secret, key, days } = req.body;

  try {
    // Fetch current expiry first
    const fetchRes = await pool.query(
      "SELECT expiry_date FROM licenses WHERE key = $1 OR raw_key = $1",
      [key]
    );
    if (fetchRes.rows.length === 0)
      return res.status(404).json({ success: false });

    const currentExpiry = new Date(fetchRes.rows[0].expiry_date);
    currentExpiry.setDate(currentExpiry.getDate() + parseInt(days));

    const updateRes = await pool.query(
      "UPDATE licenses SET expiry_date = $1 WHERE key = $2 OR raw_key = $2 RETURNING *",
      [currentExpiry, key]
    );

    res.json({
      success: true,
      message: `Đã gia hạn thêm ${days} ngày`,
      newExpiry: updateRes.rows[0].expiry_date,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * LICENSE INFO (Public - User can check their own license)
 */
app.post("/api/license/info", async (req, res) => {
  const { key } = req.body;
  if (!key)
    return res
      .status(400)
      .json({ success: false, message: "Thiếu license key" });

  try {
    const result = await pool.query(
      "SELECT type, client_name, created_at, expiry_date, max_machines, activated_machines, status, smart_schedule_enabled FROM licenses WHERE key = $1 OR raw_key = $1",
      [key]
    );

    if (result.rows.length === 0) {
      return res.json({ success: false, message: "Không tìm thấy license" });
    }

    const license = result.rows[0];
    const now = new Date();
    const expiry = new Date(license.expiry_date);
    const daysRemaining = Math.max(
      0,
      Math.ceil((expiry - now) / (1000 * 60 * 60 * 24))
    );

    res.json({
      success: true,
      license: {
        type: license.type,
        clientName: license.client_name,
        createdAt: license.created_at,
        expiryDate: license.expiry_date,
        maxMachines: license.max_machines,
        activatedMachines: (license.activated_machines || []).length,
        status: license.status,
        daysRemaining,
        isExpired: now > expiry,
        smartScheduleEnabled: hasSmartScheduleAccess(license),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * TOGGLE SMART SCHEDULE PRO ADD-ON (Admin)
 */
app.post("/api/license/smart-schedule", authMiddleware, async (req, res) => {
  const { key, enabled } = req.body;
  if (!key) {
    return res.status(400).json({ success: false, message: "Thiếu license key" });
  }
  try {
    const isEnabled = Boolean(enabled);
    const result = await pool.query(
      `
        UPDATE licenses
        SET smart_schedule_enabled = $1,
            smart_schedule_activated_at = CASE WHEN $1 THEN COALESCE(smart_schedule_activated_at, NOW()) ELSE smart_schedule_activated_at END
        WHERE key = $2 OR raw_key = $2
        RETURNING *;
      `,
      [isEnabled, key]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Không tìm thấy license" });
    }
    res.json({
      success: true,
      smartScheduleEnabled: Boolean(result.rows[0].smart_schedule_enabled),
      license: result.rows[0],
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * SMART SCHEDULE PRO SOLVER (Greedy + CP-SAT + Validator)
 * Runs on VPS for licensed machines. Returns preview stats if 100k add-on is not yet unlocked,
 * or full optimized schedule when smartScheduleEnabled is true.
 */
let activeSmartScheduleSolvers = 0;
const MAX_CONCURRENT_SMART_SOLVERS = 2;
const SUPPORTED_RESEARCH_VARIANTS = [
  "greedy_only",
  "cpsat_no_warmstart",
  "cpsat_warmstart",
  "hybrid_full",
];

const isLocalResearchRequest = (req) => {
  const host = String(req.hostname || "").toLowerCase();
  const ip = String(req.ip || req.socket?.remoteAddress || "");
  const isLocalHost = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const isLocalIp = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "";
  return isLocalHost && isLocalIp;
};

const smartScheduleSolveAuthMiddleware = (req, res, next) => {
  if (req.body?.researchMode === true && isLocalResearchRequest(req)) {
    req.cloudLicense = {
      id: "local-research",
      machineId: String(req.headers["x-k-sport-machine"] || "local-research"),
      activatedMachines: [],
      smartScheduleEnabled: true,
      isLocalResearch: true,
    };
    return next();
  }
  return cloudLicenseMiddleware(req, res, next);
};

app.get("/api/smart-schedule/research-health", async (req, res) => {
  const fs = require("fs");
  const { spawn } = require("child_process");
  const solverPath = path.join(__dirname, "smart_schedule_solver.py");
  const solverExists = fs.existsSync(solverPath);
  const pythonBin = process.env.KSPORT_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
  const isLocal = isLocalResearchRequest(req);

  const probe = await new Promise((resolve) => {
    const child = spawn(
      pythonBin,
      [
        "-c",
        "import json, sys; info={'pythonVersion': sys.version.split()[0]}; " +
          "import importlib.util; spec=importlib.util.find_spec('ortools'); " +
          "info['ortoolsAvailable']=spec is not None; " +
          "\nif spec is not None:\n import ortools; info['ortoolsVersion']=getattr(ortools, '__version__', 'unknown')\n" +
          "print(json.dumps(info))",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, errorCode: "PYTHON_TIMEOUT", message: "Kiểm tra Python quá thời gian." });
    }, 8000);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, errorCode: "PYTHON_UNAVAILABLE", message: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return resolve({ ok: false, errorCode: "PYTHON_ERROR", message: stderr.trim() || `Python exited with code ${code}` });
      }
      try {
        resolve({ ok: true, data: JSON.parse(stdout.trim()) });
      } catch {
        resolve({ ok: false, errorCode: "PYTHON_PARSE_ERROR", message: stdout.trim() || "Không đọc được thông tin Python." });
      }
    });
  });

  if (!probe.ok) {
    return res.status(503).json({
      success: false,
      status: "error",
      errorCode: probe.errorCode,
      service: "ksport-smart-schedule-research",
      schemaVersion: "ksport-research-log-v1",
      port: Number(PORT),
      isLocal,
      pythonAvailable: false,
      ortoolsAvailable: false,
      solverExists,
      supportedVariants: SUPPORTED_RESEARCH_VARIANTS,
      message: `Không thể khởi chạy Python (${pythonBin}): ${probe.message}`,
    });
  }

  const ortoolsAvailable = Boolean(probe.data?.ortoolsAvailable);
  const ok = solverExists && ortoolsAvailable;
  return res.status(ok ? 200 : 503).json({
    success: ok,
    status: ok ? "ok" : "degraded",
    errorCode: !solverExists ? "SOLVER_MISSING" : (!ortoolsAvailable ? "ORTOOLS_UNAVAILABLE" : null),
    service: "ksport-smart-schedule-research",
    schemaVersion: "ksport-research-log-v1",
    port: Number(PORT),
    isLocal,
    pythonAvailable: true,
    pythonVersion: probe.data?.pythonVersion || null,
    ortoolsAvailable,
    ortoolsVersion: probe.data?.ortoolsVersion || null,
    solverExists,
    supportedVariants: SUPPORTED_RESEARCH_VARIANTS,
    supportedStrategies: [
      "balanced_time",
      "earliest_finish",
      "organization_priority",
      "athlete_experience",
      "minimal_disruption",
    ],
    maxTimeSeconds: isLocal ? 300 : 120,
    message: ok
      ? "Máy chủ nghiên cứu sẵn sàng (Python + OR-Tools CP-SAT)."
      : !solverExists
        ? "Thiếu tệp smart_schedule_solver.py trên máy chủ."
        : "Python chưa cài đặt thư viện ortools.",
  });
});

app.post("/api/smart-schedule/solve", smartScheduleSolveAuthMiddleware, async (req, res) => {
  const {
    categories = [],
    tournamentDays = [],
    matCount = 4,
    sessionConfig = {},
    customEvents = [],
    manualSchedule = null,
    minRestMinutes = 20,
    transitionMinutes = 0,
    maxTimeSeconds = 30,
    kataMode = "per_mat_kata_first",
    intraAgeMode = "preferred",
    competitionLevelOrder = "advanced_before_grassroots",
    dayAllocationMode = "balanced",
    strictTargetEndTime = false,
    daySessionConfigs = null,
    matOperatingWindows = null,
    selectedStrategies = null,
    randomSeed = 0,
    algorithmVariant = "hybrid_full",
    researchMode = false,
    multiPlan = true,
    requireCpSat = false,
    previewOnly = false,
  } = req.body || {};

  const isUnlocked = Boolean(req.cloudLicense?.smartScheduleEnabled);
  if (!isUnlocked && !previewOnly) {
    return res.status(403).json({
      success: false,
      requiresUpgrade: true,
      upgradePriceVnd: 100000,
      message: "Tính năng Smart Schedule Pro yêu cầu gói mở rộng 100.000đ.",
    });
  }

  if (!Array.isArray(categories) || categories.length === 0 || !Array.isArray(tournamentDays) || tournamentDays.length === 0) {
    return res.status(400).json({ success: false, message: "Thiếu danh sách nội dung hoặc ngày thi đấu." });
  }
  if (categories.length > 400) {
    return res.status(400).json({ success: false, message: "Số lượng nội dung vượt quá giới hạn xử lý (tối đa 400)." });
  }

  if (activeSmartScheduleSolvers >= MAX_CONCURRENT_SMART_SOLVERS) {
    return res.status(429).json({
      success: false,
      message: "Máy chủ tối ưu đang xử lý tối đa yêu cầu đồng thời. Vui lòng thử lại sau vài giây.",
    });
  }

  const normalizedVariant = String(algorithmVariant || "hybrid_full").trim();
  const canonicalVariant = normalizedVariant === "cpsat_with_warmstart" ? "cpsat_warmstart" : normalizedVariant;
  if (!SUPPORTED_RESEARCH_VARIANTS.includes(canonicalVariant)) {
    return res.status(400).json({
      success: false,
      errorCode: "UNSUPPORTED_ALGORITHM_VARIANT",
      message: `Biến thể thuật toán không được hỗ trợ: ${normalizedVariant}. Hỗ trợ: ${SUPPORTED_RESEARCH_VARIANTS.join(", ")}`,
    });
  }

  const { spawn } = require("child_process");
  const solverPath = path.join(__dirname, "smart_schedule_solver.py");
  const pythonBin = process.env.KSPORT_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
  const isLocalResearch = Boolean(researchMode) && isLocalResearchRequest(req);
  const maxAllowedSec = isLocalResearch ? 300 : 120;
  const boundedSeconds = Math.max(2, Math.min(maxAllowedSec, Number(maxTimeSeconds) || 30));

  const solverInput = JSON.stringify({
    categories: categories.slice(0, 400),
    tournamentDays: tournamentDays.slice(0, 14),
    matCount: Math.max(1, Math.min(16, Number(matCount) || 4)),
    sessionConfig,
    customEvents: Array.isArray(customEvents) ? customEvents.slice(0, 100) : [],
    manualSchedule,
    minRestMinutes: Math.max(0, Math.min(180, Number(minRestMinutes) || 20)),
    transitionMinutes: Math.max(0, Math.min(30, Number(transitionMinutes) || 0)),
    maxTimeSeconds: boundedSeconds,
    kataMode,
    intraAgeMode,
    competitionLevelOrder,
    dayAllocationMode,
    strictTargetEndTime: Boolean(strictTargetEndTime),
    daySessionConfigs: daySessionConfigs && typeof daySessionConfigs === "object" ? daySessionConfigs : null,
    matOperatingWindows: matOperatingWindows && typeof matOperatingWindows === "object" ? matOperatingWindows : null,
    selectedStrategies: Array.isArray(selectedStrategies) ? selectedStrategies : null,
    randomSeed: Number(randomSeed) || 0,
    algorithmVariant: canonicalVariant,
    workers: 2,
    multiPlan: Boolean(multiPlan),
    requireCpSat: Boolean(requireCpSat),
  });

  activeSmartScheduleSolvers += 1;
  try {
    const solved = await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, [solverPath], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timeoutMs = (boundedSeconds + 15) * 1000;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(Object.assign(new Error("Smart Schedule Solver quá thời gian xử lý"), { errorCode: "SOLVER_TIMEOUT" }));
      }, timeoutMs);

      res.on("close", () => {
        if (!res.writableEnded && !child.killed) child.kill("SIGTERM");
      });

      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(Object.assign(new Error(`Lỗi khởi chạy Python solver: ${err.message}`), { errorCode: "PYTHON_PROCESS_ERROR" }));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          return reject(Object.assign(new Error(stderr || `Solver exited with code ${code}`), { errorCode: "PYTHON_PROCESS_ERROR" }));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Object.assign(new Error("Không đọc được kết quả từ Smart Schedule Solver"), { errorCode: "RESPONSE_SCHEMA_MISMATCH" }));
        }
      });
      child.stdin.write(solverInput);
      child.stdin.end();
    });

    if (!solved?.success) {
      return res.json({
        success: false,
        errorCode: solved?.errorCode || null,
        solverStatus: solved?.solverStatus || "INFEASIBLE",
        diagnosis: solved?.diagnosis || null,
        lowerBounds: solved?.lowerBounds || null,
        hasOrtools: solved?.hasOrtools,
        elapsedMs: solved?.elapsedMs,
        solverEnvironment: solved?.solverEnvironment || null,
        greedyBaseline: solved?.greedyBaseline || null,
        manualBaseline: solved?.manualBaseline || null,
        message: solved?.message || "Không tìm được lịch hợp lệ với các ràng buộc hiện tại.",
      });
    }

    if (!isUnlocked) {
      return res.json({
        success: true,
        locked: true,
        requiresUpgrade: true,
        upgradePriceVnd: 100000,
        hasOrtools: solved.hasOrtools,
        usedFallback: Boolean(solved.usedFallback),
        fallbackNotice: solved.fallbackNotice || null,
        solverStatus: solved.solverStatus,
        elapsedMs: solved.elapsedMs,
        lowerBounds: solved.lowerBounds || null,
        plans: (solved.plans || []).map((p) => ({ ...p, schedule: undefined })),
        greedyBaseline: solved.greedyBaseline ? { validation: solved.greedyBaseline.validation } : null,
        manualBaseline: solved.manualBaseline || null,
      });
    }

    return res.json({
      success: true,
      locked: false,
      hasOrtools: solved.hasOrtools,
      usedFallback: Boolean(solved.usedFallback),
      fallbackNotice: solved.fallbackNotice || null,
      solverStatus: solved.solverStatus,
      elapsedMs: solved.elapsedMs,
      lowerBounds: solved.lowerBounds || null,
      solverEnvironment: solved.solverEnvironment || null,
      plans: solved.plans || [],
      greedyBaseline: solved.greedyBaseline || null,
      manualBaseline: solved.manualBaseline || null,
    });
  } catch (err) {
    console.error("Smart Schedule solve error:", err);
    return res.status(500).json({
      success: false,
      errorCode: err.errorCode || "SOLVER_ERROR",
      message: err.message || "Lỗi máy chủ Smart Schedule",
    });
  } finally {
    activeSmartScheduleSolvers = Math.max(0, activeSmartScheduleSolvers - 1);
  }
});

/**
 * REQUEST KEY RENEWAL / SUPPORT (Public - User can submit request)
 */
app.post("/api/license/request", async (req, res) => {
  const { key, machineId, requestType, contactInfo, message } = req.body;

  if (!requestType || !machineId) {
    return res
      .status(400)
      .json({ success: false, message: "Thiếu thông tin yêu cầu" });
  }

  try {
    // Create requests table if not exists
    await pool.query(`
      CREATE TABLE IF NOT EXISTS license_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        license_key TEXT,
        machine_id TEXT NOT NULL,
        request_type VARCHAR(50) NOT NULL,
        contact_info TEXT,
        message TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        resolved_at TIMESTAMPTZ,
        admin_note TEXT
      );
    `);

    const result = await pool.query(
      `INSERT INTO license_requests (license_key, machine_id, request_type, contact_info, message)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
      [
        key || null,
        machineId,
        requestType,
        contactInfo || null,
        message || null,
      ]
    );
    res.json({
      success: true,
      message: "Yêu cầu đã được gửi thành công!",
      requestId: result.rows[0].id,
      createdAt: result.rows[0].created_at,
    });

    // Send email notification to super admins (non-blocking)
    sendNewRequestEmail({
      key,
      machineId,
      requestType,
      contactInfo,
      message,
    }).catch(() => {});
  } catch (err) {
    console.error("Request Error:", err);
    res.status(500).json({ success: false, message: "Lỗi gửi yêu cầu" });
  }
});

/**
 * LIST REQUESTS (Admin)
 */
app.get("/api/license/requests", authMiddleware, async (req, res) => {
  const { secret } = req.query;

  try {
    // Ensure table exists
    await pool.query(`
      CREATE TABLE IF NOT EXISTS license_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        license_key TEXT,
        machine_id TEXT NOT NULL,
        request_type VARCHAR(50) NOT NULL,
        contact_info TEXT,
        message TEXT,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        resolved_at TIMESTAMPTZ,
        admin_note TEXT
      );
    `);

    const result = await pool.query(`
      SELECT r.*, l.client_name 
      FROM license_requests r 
      LEFT JOIN licenses l ON (r.license_key = l.key OR r.license_key = l.raw_key)
      ORDER BY r.created_at DESC
    `);
    res.json({ success: true, requests: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * RESOLVE REQUEST (Admin)
 */
app.post("/api/license/request/resolve", authMiddleware, async (req, res) => {
  const { secret, requestId, note } = req.body;

  try {
    const result = await pool.query(
      "UPDATE license_requests SET status = 'resolved', resolved_at = NOW(), admin_note = $1 WHERE id = $2 RETURNING *",
      [note || "", requestId]
    );
    if (result.rowCount > 0) {
      res.json({ success: true, message: "Đã xử lý yêu cầu" });
    } else {
      res.status(404).json({ success: false });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// === CLOUD SYNC & TOURNAMENT MANAGEMENT ENDPOINTS ===

const publicReadMiddleware = (req, res, next) => {
  const configuredToken = String(process.env.PUBLIC_API_TOKEN || "").trim();
  if (!configuredToken) return next();
  const suppliedToken = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const expected = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    return res.status(401).json({ success: false, message: "Public API token không hợp lệ" });
  }
  return next();
};

const loadPublicData = async () => {
  const result = await pool.query(`
    SELECT id, name, start_date, end_date, location, backup_data, summary, public_data, last_synced_at
    FROM cloud_tournaments
    WHERE is_public = TRUE AND public_data IS NOT NULL
    ORDER BY last_synced_at DESC
  `);
  return result.rows.map((row) => {
    // Rebuild the narrow public DTO from the stored backup. This keeps newly
    // added safe fields (event date and computed match statistics) available
    // for already-public tournaments without requiring a second sync.
    if (row.backup_data) {
      const dataset = createPublicTournamentData({
        tournamentId: row.id,
        tournamentName: row.name,
        startDate: row.start_date,
        endDate: row.end_date,
        location: row.location,
        backupData: row.backup_data,
        summary: row.summary,
      });
      Object.defineProperty(dataset, "__athleteAliases", {
        value: row.summary?.publicAthleteAliases || {},
        enumerable: false,
      });
      Object.defineProperty(dataset, "__syncedAt", { value: row.last_synced_at?.toISOString?.() || row.last_synced_at || null, enumerable: false });
      return dataset;
    }
    const dataset = row.public_data;
    if (dataset && typeof dataset === "object") {
      Object.defineProperty(dataset, "__athleteAliases", {
        value: row.summary?.publicAthleteAliases || {},
        enumerable: false,
      });
      Object.defineProperty(dataset, "__syncedAt", { value: row.last_synced_at?.toISOString?.() || row.last_synced_at || null, enumerable: false });
    }
    return dataset;
  }).filter(Boolean);
};

const refreshEventStatus = (event) => {
  const today = new Date().toISOString().slice(0, 10);
  const status = event?.date && today < event.date
    ? "Sắp diễn ra"
    : event?.endDate && today > event.endDate
      ? "Đã kết thúc"
      : "Đang diễn ra";
  return { ...event, status };
};

// Desktop can retain one registration record for an individual's event and a
// second record for their team event.  The public directory is person-based,
// so collapse only that narrow pairing within the same event and club.
const publicDirectoryLookup = (value) => String(value || "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/[đĐ]/g, "d")
  .toLowerCase()
  .replace(/\s+/g, " ")
  .trim();

const mergePublicAthleteDirectoryRecords = (items) => {
  const groups = new Map();
  for (const item of items) {
    const key = [item?.eventId || item?.eventSlug, publicDirectoryLookup(item?.club), publicDirectoryLookup(item?.name)].join("\u001f");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()].flatMap((records) => {
    const isTeam = (item) => /\b(dong doi|team|teams)\b/.test(publicDirectoryLookup(item?.category));
    const individual = records.filter((item) => !isTeam(item));
    const team = records.filter(isTeam);
    if (records.length < 2 || individual.length === 0 || team.length === 0) return records;
    const primary = individual[0];
    const categories = [...new Set(records.map((item) => item.category).filter(Boolean))];
    const totalMatches = records.reduce((sum, item) => sum + (Number(item?.totalMatches) || 0), 0);
    const wins = records.reduce((sum, item) => sum + (Number(item?.wins) || 0), 0);
    const medalRecord = records.find((item) => item?.publicResult);
    return [{
      ...primary,
      category: categories.join(" · "),
      totalMatches,
      wins,
      winRate: totalMatches > 0 ? Math.round((wins / totalMatches) * 1000) / 10 : null,
      ...(medalRecord?.publicResult ? { publicResult: medalRecord.publicResult } : {}),
    }];
  });
};

const publicCollection = (field, transform = (item) => item) => async (req, res) => {
  try {
    const datasets = await loadPublicData();
    let items = datasets.flatMap((dataset) => Array.isArray(dataset?.[field]) ? dataset[field] : []).map(transform);
    if (field === "athletes" && items.length) {
      items = mergePublicAthleteDirectoryRecords(items);
      const ids = items.map((item) => item.id).filter(Boolean);
      const media = await pool.query(
        "SELECT public_athlete_id FROM athlete_media WHERE is_public = TRUE AND public_athlete_id = ANY($1::text[])",
        [ids],
      );
      const visible = new Set(media.rows.map((row) => row.public_athlete_id));
      items = items.map((item) => visible.has(item.id)
        ? { ...item, photoUrl: `/api/public/athletes/${encodeURIComponent(item.id)}/photo` }
        : item);
    }
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    return res.json({ items });
  } catch (err) {
    console.error(`Public API ${field} error:`, err);
    return res.status(500).json({ items: [], message: "Không thể tải dữ liệu công khai" });
  }
};

const athletePhotoMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const athletePhotoExtension = (contentType) => ({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
}[contentType]);

// Public registration uploads are deliberately opt-in. They still require a
// known K-SPORT tournament and are rate-limited because the caller is a coach,
// not an authenticated Desktop/Admin client.
const publicRegistrationMediaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.ip,
});

const resolveRegistrationTournamentOwner = async (tournamentId) => {
  const result = await pool.query(
    `SELECT id, owner_license_id
     FROM cloud_tournaments
     WHERE id = $1 AND is_purged = FALSE AND owner_license_id IS NOT NULL
     LIMIT 1`,
    [tournamentId],
  );
  return result.rows[0] || null;
};

const validatePublicRegistrationPhoto = async (req, res) => {
  if (String(process.env.PUBLIC_REGISTRATION_UPLOADS_ENABLED || "").toLowerCase() !== "true") {
    res.status(503).json({ success: false, message: "ChÆ°a báº­t upload áº£nh Ä‘Äƒng kÃ½ cÃ´ng khai" });
    return null;
  }
  const athleteId = String(req.params.athleteId || "").trim();
  const tournamentId = String(req.body?.tournamentId || "").trim();
  const clubId = String(req.body?.clubId || "").trim();
  const contentType = String(req.body?.contentType || "").toLowerCase().trim();
  const sizeBytes = Number(req.body?.sizeBytes);
  if (!athleteId || athleteId.length > 300 || !tournamentId || tournamentId.length > 255 || !clubId || clubId.length > 300 ||
      !athletePhotoMimeTypes.has(contentType) || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 5242880) {
    res.status(400).json({ success: false, message: "ThÃ´ng tin áº£nh thÃ¨ hoáº·c Ä‘Äƒng kÃ½ khÃ´ng há»£p lá»‡" });
    return null;
  }
  if (!getR2Config()) {
    res.status(503).json({ success: false, message: "R2 chÆ°a Ä‘Æ°á»£c cáº¥u hÃ¬nh" });
    return null;
  }
  const tournament = await resolveRegistrationTournamentOwner(tournamentId);
  if (!tournament) {
    res.status(404).json({ success: false, message: "Giáº£i Ä‘áº¥u chÆ°a sáºµn sÃ ng nháº­n áº£nh Ä‘Äƒng kÃ½ K-SPORT" });
    return null;
  }
  return { athleteId, tournamentId, clubId, contentType, sizeBytes, ownerLicenseId: tournament.owner_license_id };
};

app.post("/api/public/registration/athletes/:athleteId/photo-upload-url", publicRegistrationMediaLimiter, async (req, res) => {
  try {
    const input = await validatePublicRegistrationPhoto(req, res);
    if (!input) return;
    const objectKey = `registration-athletes/${input.tournamentId.replace(/[^a-zA-Z0-9_-]/g, "_")}/${input.athleteId.replace(/[^a-zA-Z0-9_-]/g, "_")}/${crypto.randomUUID()}.${athletePhotoExtension(input.contentType)}`;
    const reservation = await pool.query(`
      INSERT INTO public_registration_media (athlete_id, tournament_id, club_id, owner_license_id, updated_at)
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (athlete_id) DO UPDATE SET
        tournament_id = EXCLUDED.tournament_id,
        club_id = EXCLUDED.club_id,
        updated_at = NOW()
      WHERE public_registration_media.owner_license_id = EXCLUDED.owner_license_id
      RETURNING athlete_id
    `, [input.athleteId, input.tournamentId, input.clubId, input.ownerLicenseId]);
    if (!reservation.rowCount) return res.status(403).json({ success: false, message: "Há»“ sÆ¡ VÄV thuá»™c giáº£i K-SPORT khÃ¡c" });
    return res.json({
      success: true,
      objectKey,
      uploadUrl: presignR2({ method: "PUT", key: objectKey, expiresSeconds: 300 }),
      expiresInSeconds: 300,
    });
  } catch (err) {
    console.error("Public registration photo signature error:", err);
    return res.status(500).json({ success: false, message: "KhÃ´ng thá»ƒ táº¡o URL upload áº£nh" });
  }
});

app.post("/api/public/registration/athletes/:athleteId/photo-complete", publicRegistrationMediaLimiter, async (req, res) => {
  try {
    const input = await validatePublicRegistrationPhoto(req, res);
    if (!input) return;
    const objectKey = String(req.body?.objectKey || "").trim();
    const safePrefix = `registration-athletes/${input.tournamentId.replace(/[^a-zA-Z0-9_-]/g, "_")}/${input.athleteId.replace(/[^a-zA-Z0-9_-]/g, "_")}/`;
    if (!objectKey.startsWith(safePrefix)) {
      return res.status(400).json({ success: false, message: "KhÃ³a áº£nh khÃ´ng há»£p lá»‡" });
    }
    const reserved = await pool.query(
      `SELECT athlete_id FROM public_registration_media
       WHERE athlete_id = $1 AND tournament_id = $2 AND club_id = $3 AND owner_license_id = $4`,
      [input.athleteId, input.tournamentId, input.clubId, input.ownerLicenseId],
    );
    if (!reserved.rowCount) return res.status(409).json({ success: false, message: "PhiÃªn upload áº£nh Ä‘Ã£ háº¿t háº¡n hoáº·c khÃ´ng tá»“n táº¡i" });
    const saved = await pool.query(`
      INSERT INTO athlete_media (athlete_id, owner_license_id, public_athlete_id, object_key, content_type, size_bytes, is_public, updated_at, approved_at, approved_by)
      VALUES ($1, $2, $3, $4, $5, $6, FALSE, NOW(), NULL, NULL)
      ON CONFLICT (athlete_id) DO UPDATE SET
        public_athlete_id = EXCLUDED.public_athlete_id,
        object_key = EXCLUDED.object_key,
        content_type = EXCLUDED.content_type,
        size_bytes = EXCLUDED.size_bytes,
        is_public = FALSE,
        updated_at = NOW(),
        approved_at = NULL,
        approved_by = NULL
      WHERE athlete_media.owner_license_id = EXCLUDED.owner_license_id
      RETURNING athlete_id
    `, [input.athleteId, input.ownerLicenseId, publicId("athlete", input.athleteId), objectKey, input.contentType, input.sizeBytes]);
    if (!saved.rowCount) return res.status(403).json({ success: false, message: "Há»“ sÆ¡ VÄV thuá»™c giáº£i K-SPORT khÃ¡c" });
    return res.json({ success: true, photoStatus: "pending_admin_review", publicApproved: false });
  } catch (err) {
    console.error("Public registration photo complete error:", err);
    return res.status(500).json({ success: false, message: "KhÃ´ng thá»ƒ lÆ°u thÃ´ng tin áº£nh thÃ¨" });
  }
});

// The client uploads directly to a private R2 bucket. The VPS only issues a
// short-lived signature, so card photos never consume VPS disk or bandwidth.
app.post("/api/media/athletes/:athleteId/upload-url", cloudLicenseMiddleware, async (req, res) => {
  const athleteId = String(req.params.athleteId || "").trim();
  const contentType = String(req.body?.contentType || "").toLowerCase().trim();
  const sizeBytes = Number(req.body?.sizeBytes);
  if (!athleteId || athleteId.length > 300 || !athletePhotoMimeTypes.has(contentType) || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 5242880) {
    return res.status(400).json({ success: false, message: "Ảnh thẻ phải là JPG, PNG hoặc WebP và không quá 5 MB" });
  }
  if (!getR2Config()) return res.status(503).json({ success: false, message: "R2 chưa được cấu hình" });
  const objectKey = `athletes/${athleteId.replace(/[^a-zA-Z0-9_-]/g, "_")}/${crypto.randomUUID()}.${athletePhotoExtension(contentType)}`;
  try {
    return res.json({
      success: true,
      objectKey,
      uploadUrl: presignR2({ method: "PUT", key: objectKey, expiresSeconds: 300 }),
      expiresInSeconds: 300,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Không thể tạo URL upload ảnh" });
  }
});

app.post("/api/media/athletes/:athleteId/complete", cloudLicenseMiddleware, async (req, res) => {
  const athleteId = String(req.params.athleteId || "").trim();
  const objectKey = String(req.body?.objectKey || "").trim();
  const contentType = String(req.body?.contentType || "").toLowerCase().trim();
  const sizeBytes = Number(req.body?.sizeBytes);
  const safePrefix = `athletes/${athleteId.replace(/[^a-zA-Z0-9_-]/g, "_")}/`;
  if (!athleteId || !objectKey.startsWith(safePrefix) || !athletePhotoMimeTypes.has(contentType) || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 5242880) {
    return res.status(400).json({ success: false, message: "Thông tin ảnh thẻ không hợp lệ" });
  }
  try {
    const result = await pool.query(`
      INSERT INTO athlete_media (athlete_id, owner_license_id, public_athlete_id, object_key, content_type, size_bytes, is_public, updated_at, approved_at, approved_by)
      VALUES ($1, $2, $3, $4, $5, $6, FALSE, NOW(), NULL, NULL)
      ON CONFLICT (athlete_id) DO UPDATE SET
        public_athlete_id = EXCLUDED.public_athlete_id,
        object_key = EXCLUDED.object_key,
        content_type = EXCLUDED.content_type,
        size_bytes = EXCLUDED.size_bytes,
        is_public = FALSE,
        updated_at = NOW(),
        approved_at = NULL,
        approved_by = NULL
      WHERE athlete_media.owner_license_id = EXCLUDED.owner_license_id
      RETURNING athlete_id
    `, [athleteId, req.cloudLicense.id, publicId("athlete", athleteId), objectKey, contentType, sizeBytes]);
    if (!result.rowCount) return res.status(403).json({ success: false, message: "Hồ sơ ảnh thuộc license khác" });
    return res.json({ success: true, publicApproved: false });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Không thể lưu thông tin ảnh thẻ" });
  }
});

// Associates an admin-imported photo with its tournament so it can be reviewed
// and published in the same batch as online registration photos.
app.post("/api/media/tournaments/:tournamentId/athletes/:athleteId/photo-registration", cloudLicenseMiddleware, async (req, res) => {
  const tournamentId = String(req.params.tournamentId || "").trim();
  const athleteId = String(req.params.athleteId || "").trim();
  const clubId = String(req.body?.clubId || "").trim() || "excel-import";
  if (!tournamentId || !athleteId) return res.status(400).json({ success: false, message: "Thiếu mã giải hoặc mã VĐV" });
  try {
    await pool.query(
      `INSERT INTO public_registration_media (athlete_id, tournament_id, club_id, owner_license_id, updated_at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (athlete_id) DO UPDATE SET tournament_id=EXCLUDED.tournament_id, club_id=EXCLUDED.club_id, owner_license_id=EXCLUDED.owner_license_id, updated_at=NOW()`,
      [athleteId, tournamentId, clubId, req.cloudLicense.id],
    );
    return res.json({ success: true });
  } catch (err) {
    console.error("Imported card-photo registration error:", err);
    return res.status(500).json({ success: false, message: "Không thể liên kết ảnh thẻ với giải" });
  }
});

app.post("/api/media/athletes/:athleteId/publication", cloudLicenseMiddleware, async (req, res) => {
  const athleteId = String(req.params.athleteId || "").trim();
  const isPublic = req.body?.isPublic === true;
  try {
    const updated = await pool.query(`
      UPDATE athlete_media
      SET is_public = $2, approved_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
          approved_by = CASE WHEN $2 THEN 'ADMIN' ELSE NULL END
      WHERE athlete_id = $1 AND owner_license_id = $3
      RETURNING public_athlete_id, is_public
    `, [athleteId, isPublic, req.cloudLicense.id]);
    if (!updated.rowCount) return res.status(404).json({ success: false, message: "Chưa có ảnh thẻ để duyệt" });
    return res.json({ success: true, athleteId: updated.rows[0].public_athlete_id, publicApproved: updated.rows[0].is_public });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Không thể cập nhật quyền công khai ảnh" });
  }
});

// Card photos submitted from the public registration form stay private until
// approval. A licensed Desktop/Admin client can still request a short-lived
// viewing URL for review without making the photo publicly accessible.
app.get("/api/media/athletes/:athleteId/view-url", cloudLicenseMiddleware, async (req, res) => {
  const athleteId = String(req.params.athleteId || "").trim();
  if (!athleteId || athleteId.length > 300) {
    return res.status(400).json({ success: false, message: "Mã VĐV không hợp lệ" });
  }
  try {
    const media = await pool.query(
      `SELECT object_key, content_type, is_public
       FROM athlete_media
       WHERE athlete_id = $1 AND owner_license_id = $2
       LIMIT 1`,
      [athleteId, req.cloudLicense.id],
    );
    if (!media.rowCount) {
      return res.status(404).json({ success: false, message: "Chưa có ảnh thẻ cho VĐV này" });
    }
    return res.json({
      success: true,
      contentType: media.rows[0].content_type,
      publicApproved: media.rows[0].is_public,
      viewUrl: presignR2({ method: "GET", key: media.rows[0].object_key, expiresSeconds: 300 }),
      expiresInSeconds: 300,
    });
  } catch (err) {
    console.error("Athlete card-photo view URL error:", err);
    return res.status(500).json({ success: false, message: "Không thể mở ảnh thẻ" });
  }
});

// Lets the owner of a tournament approve all currently submitted card photos
// in one review action. The photos remain scoped to that tournament/license.
app.post("/api/media/tournaments/:tournamentId/photos/publication", cloudLicenseMiddleware, async (req, res) => {
  const tournamentId = String(req.params.tournamentId || "").trim();
  const isPublic = req.body?.isPublic === true;
  if (!tournamentId || tournamentId.length > 255) {
    return res.status(400).json({ success: false, message: "Mã giải đấu không hợp lệ" });
  }
  try {
    const tournament = await pool.query(
      `SELECT id FROM cloud_tournaments
       WHERE id = $1 AND owner_license_id = $2 AND is_purged = FALSE
       LIMIT 1`,
      [tournamentId, req.cloudLicense.id],
    );
    if (!tournament.rowCount) {
      return res.status(404).json({ success: false, message: "Không tìm thấy giải đấu thuộc license này" });
    }
    const updated = await pool.query(
      `UPDATE athlete_media AS media
       SET is_public = $1,
           approved_at = CASE WHEN $1 THEN NOW() ELSE NULL END,
           approved_by = CASE WHEN $1 THEN 'ADMIN_BATCH' ELSE NULL END
       FROM public_registration_media AS registration
       WHERE media.athlete_id = registration.athlete_id
         AND registration.tournament_id = $2
         AND media.owner_license_id = $3
         AND registration.owner_license_id = $3
       RETURNING media.athlete_id`,
      [isPublic, tournamentId, req.cloudLicense.id],
    );
    return res.json({ success: true, publicApproved: isPublic, count: updated.rowCount });
  } catch (err) {
    console.error("Tournament card-photo publication error:", err);
    return res.status(500).json({ success: false, message: "Không thể cập nhật quyền ảnh thẻ của giải" });
  }
});

app.get("/api/public/athletes/:publicAthleteId/photo", async (req, res) => {
  try {
    const media = await pool.query(
      "SELECT object_key FROM athlete_media WHERE public_athlete_id = $1 AND is_public = TRUE",
      [String(req.params.publicAthleteId || "").trim()],
    );
    if (!media.rowCount) return res.status(404).end();
    return res.redirect(302, presignR2({ method: "GET", key: media.rows[0].object_key, expiresSeconds: 300 }));
  } catch {
    return res.status(404).end();
  }
});

app.get("/api/public/events", publicReadMiddleware, async (req, res) => {
  try {
    const datasets = await loadPublicData();
    const items = datasets.map((dataset) => refreshEventStatus(dataset.event)).filter((event) => event?.slug);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    return res.json({ items });
  } catch (err) {
    console.error("Public API events error:", err);
    return res.status(500).json({ items: [], message: "Không thể tải danh sách giải đấu" });
  }
});

app.get("/api/public/events/:slug", publicReadMiddleware, async (req, res) => {
  try {
    const datasets = await loadPublicData();
    const event = datasets.map((dataset) => dataset.event).find((item) => item?.slug === req.params.slug);
    if (!event) return res.status(404).json({ message: "Không tìm thấy giải đấu" });
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    return res.json(refreshEventStatus(event));
  } catch {
    return res.status(500).json({ message: "Không thể tải giải đấu" });
  }
});

app.get("/api/public/events/:slug/statistics", publicReadMiddleware, async (req, res) => {
  try {
    const dataset = (await loadPublicData()).find((item) => item?.event?.slug === req.params.slug);
    if (!dataset) return res.status(404).json({ message: "KhÃ´ng tÃ¬m tháº¥y giáº£i Ä‘áº¥u" });
    res.set("Cache-Control", "public, max-age=15, stale-while-revalidate=60");
    return res.json(dataset.statistics || { source: "desktop", delegation: { rows: [], totals: {} }, fees: { settings: {}, rows: [], totals: {} } });
  } catch {
    return res.status(500).json({ message: "KhÃ´ng thá»ƒ táº£i thá»‘ng kÃª giáº£i Ä‘áº¥u" });
  }
});

app.get("/api/public/events/:slug/medal-tally", publicReadMiddleware, async (req, res) => {
  try {
    const dataset = (await loadPublicData()).find((item) => item?.event?.slug === req.params.slug);
    if (!dataset) return res.status(404).json({ message: "KhÃ´ng tÃ¬m tháº¥y giáº£i Ä‘áº¥u" });
    const type = ["kata", "kumite"].includes(String(req.query?.type || "").toLowerCase())
      ? String(req.query.type).toLowerCase()
      : "all";
    const gender = ["male", "female"].includes(String(req.query?.gender || "").toLowerCase())
      ? String(req.query.gender).toLowerCase()
      : "all";
    const tally = dataset.statistics?.medalTally;
    if (!tally) return res.status(404).json({ message: "Desktop chÆ°a Ä‘á»“ng bá»™ báº£ng tá»•ng sáº¯p huy chÆ°Æ¡ng cho giáº£i nÃ y" });
    const rows = type === "all" && gender === "all"
      ? tally.rows
      : tally.byFilter?.[`${type}:${gender}`] || [];
    res.set("Cache-Control", "no-store");
    return res.json({ rows, updatedAt: dataset.__syncedAt || null, source: "desktop" });
  } catch (err) {
    console.error("Public API medal tally error:", err);
    return res.status(500).json({ message: "KhÃ´ng thá»ƒ táº£i báº£ng tá»•ng sáº¯p huy chÆ°Æ¡ng" });
  }
});

const normalizeBtcScope = (value) => String(value || "").trim().toLocaleLowerCase("vi");

async function verifyBtcPortalSession(req, event) {
  const sessionCookie = String(req.headers["x-ksport-web-session"] || "").trim();
  if (!sessionCookie || sessionCookie.length > 12_000) return null;
  // k-sport.net redirects to the canonical www host. Calling the canonical
  // host directly preserves the BTC session cookie during server-to-server
  // verification instead of losing it on that cross-origin redirect.
  const webOrigin = String(process.env.KSPORT_WEB_ORIGIN || "https://www.k-sport.net").replace(/\/$/, "");
  try {
    const response = await fetch(`${webOrigin}/api/internal/btc-session`, {
      headers: { Cookie: sessionCookie, Accept: "application/json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return null;
    const session = await response.json();
    if (!session?.authorized || (session.role !== "admin" && session.role !== "btc")) return null;
    if (session.role === "admin") return session;
    const scope = normalizeBtcScope(session.tournamentId);
    if (!scope) return null;
    return scope === normalizeBtcScope(event.slug) || scope === normalizeBtcScope(event.name) ? session : null;
  } catch {
    return null;
  }
}

// The website can change only this operational flag. The request is verified
// by the website itself, then scoped again to the published tournament here.
// This avoids exposing any desktop backup data to browsers.
app.patch("/api/public/events/:slug/fees/payment", async (req, res) => {
  const club = String(req.body?.club || "").trim();
  const isPaid = req.body?.isPaid;
  if (!club || club.length > 300 || typeof isPaid !== "boolean") {
    return res.status(400).json({ message: "Dữ liệu tình trạng lệ phí không hợp lệ" });
  }
  try {
    const records = await pool.query(`
      SELECT id, name, start_date, end_date, location, backup_data, summary
      FROM cloud_tournaments
      WHERE is_public = TRUE AND public_data IS NOT NULL
    `);
    const row = records.rows.find((item) => {
      const dataset = createPublicTournamentData({
        tournamentId: item.id, tournamentName: item.name, startDate: item.start_date,
        endDate: item.end_date, location: item.location, backupData: item.backup_data || {}, summary: item.summary || {},
      });
      return dataset?.event?.slug === req.params.slug;
    });
    if (!row) return res.status(404).json({ message: "Không tìm thấy giải đấu" });
    const dataset = createPublicTournamentData({
      tournamentId: row.id, tournamentName: row.name, startDate: row.start_date,
      endDate: row.end_date, location: row.location, backupData: row.backup_data || {}, summary: row.summary || {},
    });
    if (!await verifyBtcPortalSession(req, dataset.event)) {
      return res.status(403).json({ message: "Bạn không có quyền cập nhật lệ phí của giải này" });
    }
    const feeRows = Array.isArray(row.summary?.feeStatistics?.rows) ? row.summary.feeStatistics.rows : [];
    if (!feeRows.some((item) => String(item?.club || "").trim() === club)) {
      return res.status(404).json({ message: "Không tìm thấy đơn vị trong bảng lệ phí" });
    }
    const nextSummary = {
      ...(row.summary || {}),
      feePayments: { ...(row.summary?.feePayments || {}), [club]: isPaid },
      feePaymentUpdatedAt: { ...(row.summary?.feePaymentUpdatedAt || {}), [club]: Date.now() },
      feeStatistics: {
        ...(row.summary?.feeStatistics || {}),
        rows: feeRows.map((item) => String(item?.club || "").trim() === club ? { ...item, isPaid } : item),
      },
    };
    await pool.query("UPDATE cloud_tournaments SET summary = $1::jsonb, last_synced_at = NOW() WHERE id = $2", [JSON.stringify(nextSummary), row.id]);
    return res.json({ success: true, isPaid });
  } catch (err) {
    console.error("Public BTC fee update error:", err);
    return res.status(500).json({ message: "Không thể cập nhật trạng thái lệ phí" });
  }
});

// Trang Lịch thi đấu cần hiển thị cả lịch sắp tới lẫn lịch sử của các ngày
// đã thi. API kết quả vẫn giữ riêng để phục vụ trang Kết quả/xếp hạng.
app.get("/api/public/schedule", publicReadMiddleware, async (req, res) => {
  try {
    const datasets = await loadPublicData();
    const items = datasets.flatMap((dataset) => [
      ...(Array.isArray(dataset?.schedule) ? dataset.schedule : []),
      ...(Array.isArray(dataset?.results) ? dataset.results : []),
    ]);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    return res.json({ items });
  } catch (err) {
    console.error("Public API schedule error:", err);
    return res.status(500).json({ items: [], message: "Không thể tải lịch thi đấu công khai" });
  }
});
app.get("/api/public/results", publicReadMiddleware, publicCollection("results"));
app.get(["/api/public/ranking", "/ranking"], publicReadMiddleware, async (req, res) => {
  try {
    const items = filterPublicRanking(
      (await loadPublicData()).flatMap((dataset) => Array.isArray(dataset?.ranking) ? dataset.ranking : []),
      req.query,
    );
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    return res.json({ items });
  } catch (err) {
    console.error("Public API ranking error:", err);
    return res.status(500).json({ items: [], message: "Không thể tải dữ liệu xếp hạng" });
  }
});
const resolveRequestOrigin = (req) => {
  const host = String(req?.get?.("host") || "").trim();
  if (!host) return "";
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const forwardedProtocol = String(req.headers["x-forwarded-proto"] || req.protocol || (isLocal ? "http" : "https"))
    .split(",")[0]
    .trim()
    .toLowerCase();
  const protocol = !isLocal ? "https" : (forwardedProtocol || "http");
  return `${protocol}://${host}`;
};

const normalizeContentMediaUrl = (url, req) => {
  const raw = String(url || "").trim();
  if (!raw) return "";
  const mediaMatch = raw.match(/(\/api\/public\/content-media\/.+)$/);
  if (mediaMatch && req) {
    const origin = resolveRequestOrigin(req);
    if (origin) return `${origin}${mediaMatch[1]}`;
  }
  return raw;
};

const publicNewsRow = (row, req = null) => ({
  slug: row.slug,
  title: row.title,
  category: row.category,
  summary: row.summary,
  body: Array.isArray(row.body) ? row.body : [],
  image: normalizeContentMediaUrl(row.image_url, req),
  publishedAt: String(row.published_at).slice(0, 10),
});

const publicBannerRow = (row, req = null) => ({
  id: row.id,
  eyebrow: row.eyebrow,
  title: row.title,
  description: row.description,
  image: normalizeContentMediaUrl(row.image_url, req),
  primaryLabel: row.primary_label,
  primaryHref: row.primary_href,
  secondaryLabel: row.secondary_label,
  secondaryHref: row.secondary_href,
  position: row.position,
});

const contentText = (value, maxLength = 5000) => String(value || "").trim().slice(0, maxLength);
const contentSlug = (value) => contentText(value, 180).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const publicContentImagePrefix = "public-content/";
const contentImageMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const contentUrl = (value) => {
  const url = contentText(value, 2000);
  if (!url) return "";
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
};

const readNewsPayload = (body) => {
  const title = contentText(body?.title, 300);
  const slug = contentSlug(body?.slug || title);
  const bodyItems = Array.isArray(body?.body)
    ? body.body.map((item) => contentText(item, 5000)).filter(Boolean).slice(0, 40)
    : contentText(body?.body, 5000).split(/\r?\n/).map((item) => item.trim()).filter(Boolean).slice(0, 40);
  if (!title || !slug) return null;
  return {
    slug,
    title,
    category: contentText(body?.category, 120) || "Tin tức",
    summary: contentText(body?.summary, 1000),
    body: bodyItems,
    imageUrl: contentUrl(body?.imageUrl || body?.image),
    publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(String(body?.publishedAt || "")) ? body.publishedAt : new Date().toISOString().slice(0, 10),
    isPublished: body?.isPublished === true,
  };
};

const readBannerPayload = (body) => {
  const title = contentText(body?.title, 300);
  if (!title) return null;
  return {
    eyebrow: contentText(body?.eyebrow, 180),
    title,
    description: contentText(body?.description, 1200),
    imageUrl: contentUrl(body?.imageUrl || body?.image),
    primaryLabel: contentText(body?.primaryLabel, 100),
    primaryHref: contentUrl(body?.primaryHref),
    secondaryLabel: contentText(body?.secondaryLabel, 100),
    secondaryHref: contentUrl(body?.secondaryHref),
    position: Math.max(0, Math.min(999, Number.parseInt(body?.position, 10) || 0)),
    isPublished: body?.isPublished === true,
  };
};

// CMS media is uploaded directly from the browser to R2. The VPS only issues
// a short-lived signed URL and exposes a safe redirect for public reading.
app.post("/api/admin/content/upload-url", authMiddleware, (req, res) => {
  const contentType = String(req.body?.contentType || "").toLowerCase().trim();
  const sizeBytes = Number(req.body?.sizeBytes);
  if (!contentImageMimeTypes.has(contentType) || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 8 * 1024 * 1024) {
    return res.status(400).json({ message: "Ảnh phải là JPG, PNG hoặc WebP và không quá 8 MB" });
  }
  if (!getR2Config()) return res.status(503).json({ message: "Kho ảnh R2 chưa được cấu hình" });
  const objectKey = `${publicContentImagePrefix}${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${athletePhotoExtension(contentType)}`;
  const origin = resolveRequestOrigin(req);
  try {
    return res.json({
      success: true,
      objectKey,
      uploadUrl: presignR2({ method: "PUT", key: objectKey, expiresSeconds: 300 }),
      fileUrl: `${origin}/api/public/content-media/${encodeURIComponent(objectKey)}`,
      expiresInSeconds: 300,
    });
  } catch (err) {
    console.error("Content media signature error:", err);
    return res.status(500).json({ message: "Không thể tạo URL tải ảnh lên" });
  }
});

app.get("/api/public/content-media/:key", (req, res) => {
  const objectKey = String(req.params.key || "");
  if (!objectKey.startsWith(publicContentImagePrefix) || objectKey.length > 500) {
    return res.status(404).end();
  }
  try {
    return res.redirect(302, presignR2({ method: "GET", key: objectKey, expiresSeconds: 900 }));
  } catch (err) {
    return res.status(503).end();
  }
});

app.get("/api/admin/content/news", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM public_news ORDER BY published_at DESC, created_at DESC");
    return res.json({ items: result.rows.map((row) => ({ ...publicNewsRow(row), id: row.id, isPublished: row.is_published })) });
  } catch (err) {
    return res.status(500).json({ message: "Không thể tải bài viết" });
  }
});

app.post("/api/admin/content/news", authMiddleware, async (req, res) => {
  const item = readNewsPayload(req.body);
  if (!item) return res.status(400).json({ message: "Tiêu đề bài viết không hợp lệ" });
  try {
    const result = await pool.query(
      `INSERT INTO public_news (slug, title, category, summary, body, image_url, published_at, is_published)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING *`,
      [item.slug, item.title, item.category, item.summary, JSON.stringify(item.body), item.imageUrl, item.publishedAt, item.isPublished],
    );
    return res.status(201).json({ item: { ...publicNewsRow(result.rows[0]), id: result.rows[0].id, isPublished: result.rows[0].is_published } });
  } catch (err) {
    return res.status(409).json({ message: "Đường dẫn bài viết đã tồn tại" });
  }
});

app.put("/api/admin/content/news/:id", authMiddleware, async (req, res) => {
  const item = readNewsPayload(req.body);
  if (!item) return res.status(400).json({ message: "Tiêu đề bài viết không hợp lệ" });
  try {
    const result = await pool.query(
      `UPDATE public_news SET slug=$1,title=$2,category=$3,summary=$4,body=$5::jsonb,image_url=$6,published_at=$7,is_published=$8,updated_at=NOW()
       WHERE id=$9 RETURNING *`,
      [item.slug, item.title, item.category, item.summary, JSON.stringify(item.body), item.imageUrl, item.publishedAt, item.isPublished, req.params.id],
    );
    if (!result.rowCount) return res.status(404).json({ message: "Không tìm thấy bài viết" });
    return res.json({ item: { ...publicNewsRow(result.rows[0]), id: result.rows[0].id, isPublished: result.rows[0].is_published } });
  } catch (err) {
    return res.status(409).json({ message: "Đường dẫn bài viết đã tồn tại" });
  }
});

app.delete("/api/admin/content/news/:id", authMiddleware, async (req, res) => {
  const result = await pool.query("DELETE FROM public_news WHERE id=$1 RETURNING id", [req.params.id]);
  return result.rowCount ? res.json({ success: true }) : res.status(404).json({ message: "Không tìm thấy bài viết" });
});

app.get("/api/admin/content/banners", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM public_banners ORDER BY position ASC, created_at ASC");
    return res.json({ items: result.rows.map((row) => ({ ...publicBannerRow(row), isPublished: row.is_published })) });
  } catch (err) {
    return res.status(500).json({ message: "Không thể tải banner" });
  }
});

app.post("/api/admin/content/banners", authMiddleware, async (req, res) => {
  const item = readBannerPayload(req.body);
  if (!item) return res.status(400).json({ message: "Tiêu đề banner không hợp lệ" });
  const result = await pool.query(
    `INSERT INTO public_banners (eyebrow,title,description,image_url,primary_label,primary_href,secondary_label,secondary_href,position,is_published)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [item.eyebrow, item.title, item.description, item.imageUrl, item.primaryLabel, item.primaryHref, item.secondaryLabel, item.secondaryHref, item.position, item.isPublished],
  );
  return res.status(201).json({ item: { ...publicBannerRow(result.rows[0]), isPublished: result.rows[0].is_published } });
});

app.put("/api/admin/content/banners/:id", authMiddleware, async (req, res) => {
  const item = readBannerPayload(req.body);
  if (!item) return res.status(400).json({ message: "Tiêu đề banner không hợp lệ" });
  const result = await pool.query(
    `UPDATE public_banners SET eyebrow=$1,title=$2,description=$3,image_url=$4,primary_label=$5,primary_href=$6,secondary_label=$7,secondary_href=$8,position=$9,is_published=$10,updated_at=NOW()
     WHERE id=$11 RETURNING *`,
    [item.eyebrow, item.title, item.description, item.imageUrl, item.primaryLabel, item.primaryHref, item.secondaryLabel, item.secondaryHref, item.position, item.isPublished, req.params.id],
  );
  return result.rowCount
    ? res.json({ item: { ...publicBannerRow(result.rows[0]), isPublished: result.rows[0].is_published } })
    : res.status(404).json({ message: "Không tìm thấy banner" });
});

app.delete("/api/admin/content/banners/:id", authMiddleware, async (req, res) => {
  const result = await pool.query("DELETE FROM public_banners WHERE id=$1 RETURNING id", [req.params.id]);
  return result.rowCount ? res.json({ success: true }) : res.status(404).json({ message: "Không tìm thấy banner" });
});

app.get("/api/public/news", publicReadMiddleware, async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM public_news WHERE is_published=TRUE ORDER BY published_at DESC, created_at DESC");
    return res.json({ items: result.rows.map((row) => publicNewsRow(row, req)) });
  } catch (err) {
    return res.status(500).json({ items: [], message: "Không thể tải tin tức" });
  }
});
app.get("/api/public/news/:slug", publicReadMiddleware, async (req, res) => {
  const result = await pool.query("SELECT * FROM public_news WHERE slug=$1 AND is_published=TRUE LIMIT 1", [req.params.slug]);
  return result.rowCount ? res.json(publicNewsRow(result.rows[0], req)) : res.status(404).json({ message: "Không tìm thấy bài viết" });
});
const bannerEyebrowStatusMap = {
  "Sắp diễn ra": "GIẢI ĐẤU SẮP DIỄN RA",
  "Đang diễn ra": "GIẢI ĐẤU ĐANG DIỄN RA",
  "Đã kết thúc": "GIẢI ĐẤU ĐÃ KẾT THÚC",
};

const parseDatesFromDescription = (description) => {
  const text = String(description || "");
  const fullDates = [...text.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{4})/g)].map((m) => ({
    day: Number(m[1]),
    month: Number(m[2]),
    year: Number(m[3]),
  }));
  if (fullDates.length === 0) return null;
  const fallbackYear = fullDates[fullDates.length - 1].year;
  const allPairs = [...text.matchAll(/(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?/g)].map((m) => {
    const y = m[3] ? Number(m[3]) : fallbackYear;
    return `${y}-${String(Number(m[2])).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
  });
  return {
    startDate: allPairs[0],
    endDate: allPairs[allPairs.length - 1],
  };
};

const resolveDynamicBannerRow = (row, events, req) => {
  const banner = publicBannerRow(row, req);
  const currentEyebrow = String(banner.eyebrow || "").trim().toUpperCase();
  const isStatusEyebrow =
    currentEyebrow.includes("SẮP DIỄN RA") ||
    currentEyebrow.includes("ĐANG DIỄN RA") ||
    currentEyebrow.includes("ĐÃ KẾT THÚC");
  if (!isStatusEyebrow) {
    return banner;
  }

  const normalizedBannerTitle = publicDirectoryLookup(banner.title);
  const href = String(banner.primaryHref || "");
  const matchedEvent = Array.isArray(events)
    ? events.find((ev) => {
        const slug = String(ev?.slug || "").trim();
        const id = String(ev?.id || "").trim();
        if (slug && href.includes(slug)) return true;
        if (id && href.includes(id)) return true;
        return normalizedBannerTitle && publicDirectoryLookup(ev?.name) === normalizedBannerTitle;
      })
    : null;

  if (matchedEvent) {
    const refreshed = refreshEventStatus(matchedEvent);
    const dynamicEyebrow = bannerEyebrowStatusMap[refreshed.status];
    return dynamicEyebrow ? { ...banner, eyebrow: dynamicEyebrow } : banner;
  }

  const parsedRange = parseDatesFromDescription(banner.description);
  if (parsedRange) {
    const today = new Date().toISOString().slice(0, 10);
    const status =
      parsedRange.startDate && today < parsedRange.startDate
        ? "Sắp diễn ra"
        : parsedRange.endDate && today > parsedRange.endDate
          ? "Đã kết thúc"
          : "Đang diễn ra";
    const dynamicEyebrow = bannerEyebrowStatusMap[status];
    return dynamicEyebrow ? { ...banner, eyebrow: dynamicEyebrow } : banner;
  }

  return banner;
};

app.get("/api/public/banners", publicReadMiddleware, async (req, res) => {
  const result = await pool.query("SELECT * FROM public_banners WHERE is_published=TRUE ORDER BY position ASC, created_at ASC");
  let events = [];
  try {
    const datasets = await loadPublicData();
    events = datasets.flatMap((d) => (Array.isArray(d?.events) ? d.events : []));
  } catch {
    events = [];
  }
  return res.json({ items: result.rows.map((row) => resolveDynamicBannerRow(row, events, req)) });
});

app.get("/api/public/athletes", publicReadMiddleware, publicCollection("athletes"));
app.get("/api/public/athletes/:id", publicReadMiddleware, async (req, res) => {
  try {
    const targetId = String(req.params.id || "").trim();
    const datasets = await loadPublicData();
    let athlete = datasets
      .flatMap((dataset) => dataset.athletes || [])
      .find((item) => item.id === targetId || (item.athleteCode && item.athleteCode.toUpperCase() === targetId.toUpperCase()));
    if (!athlete) {
      for (const dataset of datasets) {
        const resolvedId = dataset.__athleteAliases?.[targetId];
        if (!resolvedId) continue;
        athlete = (dataset.athletes || []).find((item) => item.id === resolvedId);
        if (athlete) break;
      }
    }
    if (!athlete) return res.status(404).json({ message: "Không tìm thấy vận động viên" });
    const media = await pool.query(
      "SELECT 1 FROM athlete_media WHERE public_athlete_id = $1 AND is_public = TRUE LIMIT 1",
      [athlete.id],
    );
    return res.json(media.rowCount
      ? { ...athlete, photoUrl: `/api/public/athletes/${encodeURIComponent(athlete.id)}/photo` }
      : athlete);
  } catch {
    return res.status(500).json({ message: "Không thể tải vận động viên" });
  }
});

app.get("/api/public/clubs", publicReadMiddleware, async (req, res) => {
  try {
    const merged = new Map();
    for (const club of (await loadPublicData()).flatMap((dataset) => dataset.clubs || [])) {
      const current = merged.get(club.id);
      merged.set(club.id, current ? { ...current, athleteCount: current.athleteCount + club.athleteCount } : club);
    }
    return res.json({ items: [...merged.values()] });
  } catch {
    return res.status(500).json({ items: [], message: "Không thể tải câu lạc bộ" });
  }
});

app.get("/api/public/clubs/:id", publicReadMiddleware, async (req, res) => {
  try {
    const clubs = (await loadPublicData()).flatMap((dataset) => dataset.clubs || []);
    const matches = clubs.filter((item) => item.id === req.params.id);
    if (!matches.length) return res.status(404).json({ message: "Không tìm thấy câu lạc bộ" });
    return res.json({ ...matches[0], athleteCount: matches.reduce((sum, item) => sum + item.athleteCount, 0) });
  } catch {
    return res.status(500).json({ message: "Không thể tải câu lạc bộ" });
  }
});

/**
 * 1. PUSH TOURNAMENT SYNC (Client App -> VPS)
 */
app.post(["/api/cloud-sync/tournament", "/cloud-sync/tournament"], cloudLicenseMiddleware, async (req, res) => {
  try {
    const {
      tournamentId, tournamentName, machineId, authorizedMachineId, startDate, endDate,
      location, totalAthletes, totalCategories, backupData, summary, isPublic,
    } = req.body || {};

    if (!tournamentId || !tournamentName || String(tournamentId).length > 255 || String(tournamentName).length > 500) {
      return res.status(400).json({ success: false, message: "Thiếu tournamentId hoặc tournamentName" });
    }
    if (String(machineId || "") !== req.cloudLicense.machineId) {
      return res.status(403).json({ success: false, message: "Machine ID trong dữ liệu không khớp thông tin xác thực" });
    }

    const jsonString = JSON.stringify(backupData || {});
    const dataSize = Buffer.byteLength(jsonString, "utf8");
    if (dataSize > 15 * 1024 * 1024) {
      return res.status(413).json({ success: false, message: "Gói Cloud sync vượt quá giới hạn 15 MB" });
    }

    const existing = await pool.query(
      `SELECT owner_license_id, machine_id, authorized_machine_id, backup_data, summary
       FROM cloud_tournaments WHERE id = $1`,
      [String(tournamentId)]
    );
    const current = existing.rows[0];
    if (current?.owner_license_id && String(current.owner_license_id) !== String(req.cloudLicense.id)) {
      return res.status(403).json({ success: false, message: "Giải đấu thuộc một license khác" });
    }
    const isUnownedLegacyRecord = Boolean(current && !current.owner_license_id);
    const belongsToActivatedMachine = req.cloudLicense.activatedMachines.includes(current?.machine_id);
    const canClaimLegacyRecord = isUnownedLegacyRecord && (
      !current.machine_id ||
      current.machine_id === req.cloudLicense.machineId ||
      belongsToActivatedMachine
    );
    if (isUnownedLegacyRecord && !canClaimLegacyRecord) {
      return res.status(403).json({ success: false, message: "Không thể nhận quyền sở hữu bản Cloud từ máy khác" });
    }
    // Old rows predate license ownership. Once their machine can be tied to the
    // authenticated license, let the current request nominate the new source.
    // Owned rows continue to enforce their designated source machine.
    if (!isUnownedLegacyRecord && current?.authorized_machine_id && current.authorized_machine_id !== req.cloudLicense.machineId) {
      return res.status(403).json({ success: false, message: "Chỉ Máy Nguồn Chính được phép cập nhật giải đấu này" });
    }

    const requestedAuthorizedMachine = String(authorizedMachineId || req.cloudLicense.machineId).trim();
    if (!req.cloudLicense.activatedMachines.includes(requestedAuthorizedMachine)) {
      return res.status(400).json({ success: false, message: "Máy Nguồn Chính chưa được kích hoạt trên license này" });
    }

    // Prevent two different machines from publishing duplicate copies of the same
    // tournament (different tournamentId, identical normalized name + start_date).
    if (!current && startDate) {
      const duplicateCheck = await pool.query(
        `SELECT id, machine_id, authorized_machine_id
         FROM cloud_tournaments
         WHERE id <> $1
           AND LOWER(TRIM(name)) = LOWER(TRIM($2))
           AND COALESCE(start_date, '') = $3
           AND (owner_license_id = $4 OR is_public = true)
         LIMIT 1`,
        [String(tournamentId), String(tournamentName), String(startDate || ""), String(req.cloudLicense.id)]
      );
      if (duplicateCheck.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Giải đấu "${tournamentName}" đã được đồng bộ từ một máy tính khác. Vui lòng gửi kết quả về máy tính chính của giải thay vì đồng bộ trực tiếp.`,
        });
      }
    }
    const publicData = isPublic === true
      ? createPublicTournamentData({ tournamentId, tournamentName, startDate, endDate, location, backupData, summary })
      : null;
    const currentPublicIds = new Set((publicData?.athletes || []).map((athlete) => athlete.id));
    const previousAliases = current?.summary?.publicAthleteAliases || {};
    const publicAthleteAliases = Object.fromEntries(
      Object.entries(previousAliases).filter(([, targetId]) => currentPublicIds.has(targetId)),
    );
    if (isPublic === true && current?.backup_data) {
      const previousIds = createPublicAthleteSourceMap({ tournamentId, backupData: current.backup_data });
      const nextIds = createPublicAthleteSourceMap({ tournamentId, backupData });
      for (const [sourceId, previousPublicId] of previousIds) {
        const nextPublicId = nextIds.get(sourceId);
        if (nextPublicId && nextPublicId !== previousPublicId) {
          publicAthleteAliases[previousPublicId] = nextPublicId;
        }
      }
    }
    const storedSummary = { ...(summary || {}), publicAthleteAliases };
    // Do not allow the desktop client's background sync to restore a heavy
    // backup after the retention job has purged a tournament.
    const endDateOnly = /^\d{4}-\d{2}-\d{2}/.test(String(endDate || ""))
      ? String(endDate).slice(0, 10)
      : null;
    const purgeAfter = new Date();
    purgeAfter.setDate(purgeAfter.getDate() - 7);
    const isPastRetention = Boolean(
      endDateOnly && new Date(`${endDateOnly}T23:59:59.999Z`) < purgeAfter
    );
    const storedBackupData = isPastRetention ? null : (backupData || {});
    const cloudStatus = isPastRetention ? "PURGED" : "ACTIVE";

    const query = `
      INSERT INTO cloud_tournaments (
        id, name, machine_id, start_date, end_date, location, 
        total_athletes, total_categories, data_size, last_synced_at, 
        status, is_purged, backup_data, summary, owner_license_id,
        authorized_machine_id, is_public, public_data
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        machine_id = EXCLUDED.machine_id,
        start_date = EXCLUDED.start_date,
        end_date = EXCLUDED.end_date,
        location = EXCLUDED.location,
        total_athletes = EXCLUDED.total_athletes,
        total_categories = EXCLUDED.total_categories,
        data_size = EXCLUDED.data_size,
        last_synced_at = NOW(),
        backup_data = EXCLUDED.backup_data,
        summary = EXCLUDED.summary,
        owner_license_id = COALESCE(cloud_tournaments.owner_license_id, EXCLUDED.owner_license_id),
        authorized_machine_id = EXCLUDED.authorized_machine_id,
        is_public = EXCLUDED.is_public,
        public_data = EXCLUDED.public_data,
        is_purged = EXCLUDED.is_purged,
        status = EXCLUDED.status;
    `;

    await pool.query(query, [
      tournamentId,
      tournamentName,
      machineId || "UNKNOWN",
      startDate || "",
      endDate || "",
      location || "",
      totalAthletes || 0,
      totalCategories || 0,
      dataSize,
      cloudStatus,
      isPastRetention,
      storedBackupData,
      storedSummary,
      req.cloudLicense.id,
      requestedAuthorizedMachine,
      isPublic === true,
      publicData
    ]);

    res.json({
      success: true,
      message: "Đồng bộ giải đấu lên Cloud VPS thành công!",
      tournamentId,
      syncedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error("Cloud Sync Push Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 2. GET ALL SYNCED TOURNAMENTS (Super Admin)
 */
app.get(["/api/cloud-sync/tournaments", "/cloud-sync/tournaments"], authMiddleware, async (req, res) => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cloud_tournaments (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(500) NOT NULL,
        machine_id VARCHAR(255),
        start_date VARCHAR(50),
        end_date VARCHAR(50),
        location TEXT,
        total_athletes INTEGER DEFAULT 0,
        total_categories INTEGER DEFAULT 0,
        data_size INTEGER DEFAULT 0,
        last_synced_at TIMESTAMPTZ DEFAULT NOW(),
        status VARCHAR(50) DEFAULT 'ACTIVE',
        is_purged BOOLEAN DEFAULT FALSE,
        backup_data JSONB,
        summary JSONB DEFAULT '{}'::jsonb,
        owner_license_id UUID,
        authorized_machine_id VARCHAR(255),
        is_public BOOLEAN DEFAULT FALSE,
        public_data JSONB
      );
    `);

    const result = await pool.query(`
      SELECT 
        id, name, machine_id, start_date, end_date, location, 
        total_athletes, total_categories, data_size, last_synced_at, 
        status, is_purged, summary
      FROM cloud_tournaments
      ORDER BY last_synced_at DESC
    `);
    res.json({ success: true, tournaments: result.rows });
  } catch (err) {
    console.error("Cloud tournaments error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 2b. PUBLIC ENDPOINT FOR CLIENT APP TO CHECK SYNC STATUS
 */
app.get(["/api/cloud-sync/synced-ids", "/cloud-sync/synced-ids"], cloudLicenseMiddleware, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        id, name, start_date, end_date, location,
        total_athletes, total_categories, last_synced_at, is_public
      FROM cloud_tournaments
      WHERE is_purged = FALSE AND owner_license_id = $1
      ORDER BY last_synced_at DESC
    `, [req.cloudLicense.id]);
    const ids = result.rows.map((r) => r.id);
    res.json({ success: true, tournaments: result.rows, ids });
  } catch (err) {
    res.status(500).json({ success: false, ids: [], tournaments: [], message: err.message });
  }
});

// Desktop pulls this lightweight map before it publishes a tournament. Web
// payment decisions therefore survive the next Desktop sync instead of being
// overwritten by an older local snapshot.
app.get(["/api/cloud-sync/tournament/:id/fee-payments", "/cloud-sync/tournament/:id/fee-payments"], cloudLicenseMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT summary FROM cloud_tournaments WHERE id = $1 AND owner_license_id = $2 LIMIT 1",
      [String(req.params.id || ""), req.cloudLicense.id],
    );
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Không tìm thấy giải đấu" });
    const summary = result.rows[0].summary || {};
    const fromRows = Array.isArray(summary?.feeStatistics?.rows)
      ? Object.fromEntries(summary.feeStatistics.rows.map((row) => [String(row?.club || "").trim(), row?.isPaid === true]).filter(([club]) => club))
      : {};
    return res.json({
      success: true,
      feePayments: { ...fromRows, ...(summary.feePayments || {}) },
      feePaymentUpdatedAt: summary?.feePaymentUpdatedAt || {},
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 3. DOWNLOAD OWNED .KBACKUP FILE (licensed desktop client)
 */
app.get(["/api/cloud-sync/download-kbackup/:id", "/cloud-sync/download-kbackup/:id"], cloudLicenseMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      "SELECT * FROM cloud_tournaments WHERE id = $1 AND owner_license_id = $2",
      [id, req.cloudLicense.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Không tìm thấy giải đấu" });
    }

    const tournament = result.rows[0];
    if (tournament.is_purged || !tournament.backup_data) {
      return res.status(410).json({ 
        success: false, 
        message: "Dữ liệu chi tiết của giải đấu này đã được dọn dẹp để tối ưu VPS." 
      });
    }

    const safeName = (tournament.name || "tournament")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9]+/g, "_");
    const fileName = `karate_${safeName}_${id.slice(0, 8)}.kbackup`;

    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.send(JSON.stringify(tournament.backup_data, null, 2));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 4. PURGE TOURNAMENT HEAVY DATA (Super Admin)
 */
app.post(["/api/cloud-sync/purge/:id", "/cloud-sync/purge/:id"], authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE cloud_tournaments 
       SET backup_data = NULL, is_purged = TRUE, status = 'PURGED' 
       WHERE id = $1 RETURNING id, name`,
      [id]
    );

    if (result.rowCount > 0) {
      res.json({ success: true, message: `Đã dọn dẹp dung lượng DB cho giải ${result.rows[0].name}` });
    } else {
      res.status(404).json({ success: false, message: "Không tìm thấy giải đấu" });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 4.5. DELETE TOURNAMENT RECORD PERMANENTLY (Super Admin)
 */
app.delete(["/api/cloud-sync/tournament/:id", "/cloud-sync/tournament/:id"], authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("DELETE FROM cloud_tournaments WHERE id = $1 RETURNING name", [id]);

    if (result.rowCount > 0) {
      res.json({ success: true, message: `Đã xóa vĩnh viễn giải "${result.rows[0].name}" khỏi VPS Database` });
    } else {
      res.status(404).json({ success: false, message: "Không tìm thấy giải đấu" });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 4.6. DELETE ALL TOURNAMENTS PERMANENTLY (Super Admin)
 */
app.delete(["/api/cloud-sync/tournaments/all", "/cloud-sync/tournaments/all"], authMiddleware, async (req, res) => {
  try {
    const result = await pool.query("DELETE FROM cloud_tournaments RETURNING id");
    res.json({ success: true, message: `Đã xóa sạch tất cả ${result.rowCount} giải đấu khỏi VPS Database!` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * 5. TRIGGER AUTO PURGE MANUALLY
 */
app.post(["/api/cloud-sync/trigger-auto-purge", "/cloud-sync/trigger-auto-purge"], authMiddleware, async (req, res) => {
  try {
    const { days = 7 } = req.body;
    await cleanupExpiredCloudResultData(days);
    res.json({ success: true, message: `Đã hoàn tất dọn backup và dữ liệu relay của các giải quá ${days} ngày` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const ensureCloudResultRelayTable = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cloud_result_relay (
      id BIGSERIAL PRIMARY KEY,
      target_channel_id VARCHAR(255) NOT NULL,
      source_machine_id VARCHAR(255),
      tournament_id VARCHAR(255) NOT NULL,
      event_key VARCHAR(500) NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (target_channel_id, tournament_id, event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_cloud_result_relay_inbox
      ON cloud_result_relay (target_channel_id, tournament_id, updated_at);
  `);
};

const isValidCloudChannel = (value) =>
  typeof value === "string" && value.startsWith("KRC-") && value.length >= 50 && value.length <= 200;

/** Capability-protected Internet result relay for Admin/Super Admin receivers. */
app.post(["/api/cloud-sync/results", "/cloud-sync/results"], async (req, res) => {
  try {
    await ensureCloudResultRelayTable();
    const { targetChannels, sourceMachineId, tournamentId, events } = req.body || {};
    const targets = [...new Set(
      (Array.isArray(targetChannels) ? targetChannels : [])
        .map((value) => String(value || "").trim())
        .filter(isValidCloudChannel)
    )].slice(0, 10);
    const safeEvents = (Array.isArray(events) ? events : [])
      .filter((event) => event && event.eventKey && event.payload)
      .slice(0, 1500);

    if (!tournamentId || targets.length === 0 || safeEvents.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Thiếu Mã nhận Cloud hợp lệ, ID giải đấu hoặc dữ liệu kết quả",
      });
    }

    const result = await pool.query(`
      WITH target_rows AS (
        SELECT UNNEST($1::text[]) AS target_channel_id
      ), event_rows AS (
        SELECT item->>'eventKey' AS event_key, item->'payload' AS payload
        FROM JSONB_ARRAY_ELEMENTS($4::jsonb) AS item
      )
      INSERT INTO cloud_result_relay (
        target_channel_id, source_machine_id, tournament_id, event_key, payload
      )
      SELECT target_rows.target_channel_id, $2, $3, event_rows.event_key, event_rows.payload
      FROM target_rows CROSS JOIN event_rows
      ON CONFLICT (target_channel_id, tournament_id, event_key)
      DO UPDATE SET
        source_machine_id = EXCLUDED.source_machine_id,
        payload = EXCLUDED.payload,
        updated_at = NOW()
      RETURNING id;
    `, [targets, String(sourceMachineId || "KRT-UNKNOWN"), String(tournamentId), JSON.stringify(safeEvents)]);

    res.json({
      success: true,
      deliveredCopies: result.rowCount,
      recipients: targets.length,
      events: safeEvents.length,
      syncedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Cloud result relay push error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get(["/api/cloud-sync/results", "/cloud-sync/results"], async (req, res) => {
  try {
    await ensureCloudResultRelayTable();
    const channelId = String(req.query.channelId || "").trim();
    if (!isValidCloudChannel(channelId)) {
      return res.status(400).json({ success: false, message: "Mã nhận Cloud không hợp lệ" });
    }
    if (req.query.health === "1") {
      return res.json({ success: true, message: "Cloud Result Relay đang hoạt động" });
    }
    const tournamentId = String(req.query.tournamentId || "").trim();
    if (!tournamentId) {
      return res.status(400).json({ success: false, message: "Thiếu ID giải đấu" });
    }
    const sinceValue = String(req.query.since || "").trim();
    const since = sinceValue && !Number.isNaN(Date.parse(sinceValue))
      ? sinceValue
      : "1970-01-01T00:00:00.000Z";
    const result = await pool.query(`
      SELECT id, source_machine_id, tournament_id, event_key, payload, updated_at,
             TO_CHAR(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_cursor
      FROM cloud_result_relay
      WHERE target_channel_id = $1
        AND tournament_id = $2
        AND updated_at > $3::timestamptz
      ORDER BY updated_at ASC, id ASC
      LIMIT 1500;
    `, [channelId, tournamentId, since]);

    res.json({
      success: true,
      cursor: result.rows.length
        ? result.rows[result.rows.length - 1].updated_at_cursor
        : since,
      events: result.rows.map((row) => ({
        id: row.id,
        sourceMachineId: row.source_machine_id,
        tournamentId: row.tournament_id,
        eventKey: row.event_key,
        payload: row.payload,
        // Keep PostgreSQL's microsecond precision for the next `since` cursor.
        updatedAt: row.updated_at_cursor,
      })),
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Cloud result relay pull error:", err);
    res.status(500).json({ success: false, events: [], message: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`License Server (PostgreSQL) running on port ${PORT}`);
});
