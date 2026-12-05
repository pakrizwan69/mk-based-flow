'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, DEFAULT_TARIFFS } = require('./security');

function initDatabase(config) {
  const dir = path.dirname(config.dbPath);
  if (config.dbPath !== ':memory:') {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(config.dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      credit_plan TEXT NOT NULL DEFAULT 'credits_45000' CHECK (credit_plan IN ('credits_25000', 'credits_45000', 'unlimited')),
      credit_balance INTEGER,
      plan_credits INTEGER,
      expires_at TEXT,
      max_devices INTEGER NOT NULL DEFAULT 1,
      active_slot_id INTEGER,
      assigned_slot_id INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'extension' CHECK (kind IN ('extension', 'web', 'admin')),
      device_id TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS user_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      last_ip TEXT NOT NULL DEFAULT '',
      first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(user_id, device_id)
    );

    CREATE TABLE IF NOT EXISTS cookie_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      cookies_json TEXT NOT NULL,
      cookie_count INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'expired')),
      earliest_expiry INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      last_report_reason TEXT NOT NULL DEFAULT '',
      last_reported_at TEXT,
      report_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS credit_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      charge_id TEXT UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('generation', 'download_4k', 'admin_adjust', 'plan_assign')),
      model TEXT,
      amount INTEGER NOT NULL,
      balance_after INTEGER,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_user_created ON credit_ledger(user_id, id DESC);

    CREATE TABLE IF NOT EXISTS expiry_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      slot_key TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  seedDefaults(db, config);
  return db;
}

function seedDefaults(db, config) {
  const defaultSettings = {
    tariffs: DEFAULT_TARIFFS,
    proxy: {
      enabled: false,
      scheme: 'PROXY',
      host: '',
      port: 3128,
      username: '',
      password: ''
    },
    channel: {
      enabled: false,
      title: 'Follow FlowbyAura on WhatsApp',
      link: 'https://whatsapp.com/channel/0029Vb8vZzRCXC3PTRV59E1p'
    },
    portal: {
      brandName: 'FlowbyAura',
      supportUrl: ''
    }
  };

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)
  `);
  for (const [key, val] of Object.entries(defaultSettings)) {
    insertSetting.run(key, JSON.stringify(val));
  }

  // Bootstrap initial admin if no admin user exists yet
  const existingAdmin = db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get();
  if (!existingAdmin) {
    const hash = hashPassword(config.adminBootstrapPassword);
    db.prepare(`
      INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes)
      VALUES (?, ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Bootstrap administrator account')
    `).run(config.adminBootstrapName, config.adminBootstrapEmail, hash);
  }
}

function getSetting(db, key, fallback = null) {
  const row = db.prepare(`SELECT value_json FROM settings WHERE key = ?`).get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

function setSetting(db, key, value) {
  db.prepare(`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value));
}

module.exports = {
  initDatabase,
  getSetting,
  setSetting
};
