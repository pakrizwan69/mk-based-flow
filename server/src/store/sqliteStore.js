'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HttpError } = require('../http');
const { PLAN_DEFAULTS } = require('../security');

function nowIso() {
  return new Date().toISOString();
}

function createSqliteStore({ DatabaseSync, dbPath }) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try { db.exec('PRAGMA journal_mode = WAL;'); } catch {
    try { db.exec('PRAGMA journal_mode = DELETE;'); } catch { /* ignore */ }
  }
  db.exec(`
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

  return {
    driver: 'sqlite',
    close() {
      db.close();
    },

    seedDefaults({ defaultSettings, admin }) {
      const insertSetting = db.prepare(`INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)`);
      for (const [k, v] of Object.entries(defaultSettings)) {
        insertSetting.run(k, JSON.stringify(v));
      }
      const existingAdmin = db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get();
      if (!existingAdmin) {
        db.prepare(`
          INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes)
          VALUES (?, ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Bootstrap administrator account')
        `).run(admin.name, admin.email, admin.passwordHash);
      }
    },

    getSetting(key, fallback = null) {
      const row = db.prepare(`SELECT value_json FROM settings WHERE key = ?`).get(key);
      if (!row) return fallback;
      try { return JSON.parse(row.value_json); } catch { return fallback; }
    },

    setSetting(key, value) {
      db.prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(key, JSON.stringify(value));
    },

    getUserById(id) {
      return db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) || null;
    },

    getUserByEmail(email) {
      return db.prepare(`SELECT * FROM users WHERE email = ?`).get(String(email || '').trim().toLowerCase()) || null;
    },

    listUsersWithCounts() {
      const rows = db.prepare(`SELECT * FROM users ORDER BY id DESC`).all();
      const now = nowIso();
      const devStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`);
      const sessStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND kind != 'admin' AND expires_at > ?`);
      return rows.map(u => ({
        user: u,
        deviceCount: devStmt.get(u.id)?.cnt || 0,
        activeSessionCount: sessStmt.get(u.id, now)?.cnt || 0
      }));
    },

    getUserCounts(userId) {
      const now = nowIso();
      const dev = db.prepare(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`).get(userId);
      const sess = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND kind != 'admin' AND expires_at > ?`).get(userId, now);
      return { deviceCount: dev?.cnt || 0, activeSessionCount: sess?.cnt || 0 };
    },

    createUser({ name, email, passwordHash, role, status, creditPlan, creditBalance, planCredits, expiresAt, maxDevices, assignedSlotId, notes, ledgerNote }) {
      db.exec('BEGIN IMMEDIATE');
      let createdId;
      try {
        const info = db.prepare(`
          INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, assigned_slot_id, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(name, email, passwordHash, role, status, creditPlan, creditBalance, planCredits, expiresAt, maxDevices, assignedSlotId, notes);
        createdId = Number(info.lastInsertRowid);
        db.prepare(`
          INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
          VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
        `).run(createdId, creditBalance ?? 0, creditBalance, ledgerNote);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }
      return this.getUserById(createdId);
    },

    updateUser(id, fields, ledgerNote = null) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          UPDATE users SET
            name = ?, email = ?, password_hash = ?, role = ?, status = ?,
            credit_plan = ?, credit_balance = ?, plan_credits = ?,
            expires_at = ?, max_devices = ?, assigned_slot_id = ?, notes = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `).run(
          fields.name, fields.email, fields.passwordHash, fields.role, fields.status,
          fields.creditPlan, fields.creditBalance, fields.planCredits,
          fields.expiresAt, fields.maxDevices, fields.assignedSlotId, fields.notes,
          id
        );
        if (ledgerNote) {
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
          `).run(id, fields.creditBalance ?? 0, fields.creditBalance, ledgerNote);
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }
      return this.getUserById(id);
    },

    deleteUser(id) {
      db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
    },

    setUserActiveSlot(userId, slotId) {
      db.prepare(`UPDATE users SET active_slot_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(slotId, userId);
    },

    updatePasswordById(userId, passwordHash) {
      db.prepare(`UPDATE users SET password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(passwordHash, userId);
    },

    resetAdminCredentials({ email, passwordHash, name }) {
      const existing = this.getUserByEmail(email);
      if (existing) {
        db.prepare(`
          UPDATE users SET password_hash = ?, role = 'admin', status = 'active', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
        `).run(passwordHash, existing.id);
        return { created: false, email };
      }
      db.prepare(`
        INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes)
        VALUES (?, ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Reset CLI admin')
      `).run(name, email, passwordHash);
      return { created: true, email };
    },

    createSession({ token, userId, kind, deviceId, userAgent, ip, expiresAt }) {
      db.prepare(`
        INSERT INTO sessions (token, user_id, kind, device_id, user_agent, ip, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(token, userId, kind, deviceId, userAgent, ip, expiresAt);
    },

    getSessionUser(token) {
      if (!token) return null;
      const row = db.prepare(`
        SELECT
          s.token AS session_token,
          s.kind AS session_kind,
          s.device_id AS session_device_id,
          s.expires_at AS session_expires_at,
          u.*
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
      `).get(token);
      if (!row) return null;
      if (Date.parse(row.session_expires_at) <= Date.now()) {
        db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
        return null;
      }
      db.prepare(`UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE token = ?`).run(token);
      return row;
    },

    deleteSession(token) {
      db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
    },

    revokeUserSessions(userId) {
      db.prepare(`DELETE FROM sessions WHERE user_id = ? AND kind != 'admin'`).run(userId);
    },

    listUserDevices(userId) {
      return db.prepare(`SELECT * FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC`).all(userId);
    },

    listUserSessions(userId) {
      return db.prepare(`
        SELECT token, kind, device_id, user_agent, ip, created_at, last_seen_at, expires_at
        FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC
      `).all(userId);
    },

    registerUserDevice(user, deviceId, ip = '') {
      const cleanId = String(deviceId || '').trim();
      if (!cleanId) return;
      const existing = db.prepare(`SELECT id FROM user_devices WHERE user_id = ? AND device_id = ?`).get(user.id, cleanId);
      if (existing) {
        db.prepare(`UPDATE user_devices SET last_ip = ?, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(ip, existing.id);
        return;
      }
      const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`).get(user.id);
      const maxDevices = Math.max(1, Number(user.max_devices || 1));
      if (countRow.cnt >= maxDevices) {
        throw new HttpError(
          403,
          `Device limit reached (${maxDevices} device${maxDevices === 1 ? '' : 's'} allowed). Ask your admin to reset devices.`
        );
      }
      db.prepare(`INSERT INTO user_devices (user_id, device_id, last_ip) VALUES (?, ?, ?)`).run(user.id, cleanId, ip);
    },

    resetUserDevices(userId, deviceId = null, revokeSessions = false) {
      if (deviceId) {
        db.prepare(`DELETE FROM user_devices WHERE user_id = ? AND device_id = ?`).run(userId, String(deviceId));
      } else {
        db.prepare(`DELETE FROM user_devices WHERE user_id = ?`).run(userId);
      }
      if (revokeSessions) {
        this.revokeUserSessions(userId);
      }
    },

    listCookieSessionsSummary() {
      return db.prepare(`
        SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
        FROM cookie_sessions
        ORDER BY id ASC
      `).all();
    },

    listActiveCookieSlots(assignedSlotId = null) {
      if (assignedSlotId) {
        return db.prepare(`
          SELECT id, name, version, cookie_count, status, earliest_expiry
          FROM cookie_sessions
          WHERE id = ? AND status = 'active'
        `).all(assignedSlotId);
      }
      return db.prepare(`
        SELECT id, name, version, cookie_count, status, earliest_expiry
        FROM cookie_sessions
        WHERE status = 'active'
        ORDER BY id ASC
      `).all();
    },

    getCookieSessionById(id) {
      return db.prepare(`SELECT * FROM cookie_sessions WHERE id = ?`).get(id) || null;
    },

    getActiveCookieSessionById(id) {
      return db.prepare(`SELECT * FROM cookie_sessions WHERE id = ? AND status = 'active'`).get(id) || null;
    },

    createCookieSession({ name, cookiesJson, cookieCount, status, earliestExpiry, notes }) {
      const info = db.prepare(`
        INSERT INTO cookie_sessions (name, cookies_json, cookie_count, version, status, earliest_expiry, notes)
        VALUES (?, ?, ?, 1, ?, ?, ?)
      `).run(name, cookiesJson, cookieCount, status, earliestExpiry, notes);
      return db.prepare(`
        SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
        FROM cookie_sessions WHERE id = ?
      `).get(Number(info.lastInsertRowid));
    },

    updateCookieSession(id, { name, cookiesJson, cookieCount, version, status, earliestExpiry, notes, clearReports }) {
      db.prepare(`
        UPDATE cookie_sessions SET
          name = ?, cookies_json = ?, cookie_count = ?, version = ?, status = ?,
          earliest_expiry = ?, notes = ?,
          last_report_reason = CASE WHEN ? THEN '' ELSE last_report_reason END,
          report_count = CASE WHEN ? THEN 0 ELSE report_count END,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ?
      `).run(name, cookiesJson, cookieCount, version, status, earliestExpiry, notes, clearReports ? 1 : 0, clearReports ? 1 : 0, id);
      return db.prepare(`
        SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
        FROM cookie_sessions WHERE id = ?
      `).get(id);
    },

    deleteCookieSession(id) {
      db.prepare(`UPDATE users SET assigned_slot_id = NULL WHERE assigned_slot_id = ?`).run(id);
      db.prepare(`UPDATE users SET active_slot_id = NULL WHERE active_slot_id = ?`).run(id);
      db.prepare(`DELETE FROM cookie_sessions WHERE id = ?`).run(id);
    },

    recordExpiryReport({ userId, slotKey, version, reason }) {
      db.prepare(`INSERT INTO expiry_reports (user_id, slot_key, version, reason) VALUES (?, ?, ?, ?)`).run(userId, slotKey, version, reason);
      const slotId = Number(slotKey);
      let queued = false;
      if (Number.isInteger(slotId) && slotId > 0) {
        const slot = db.prepare(`SELECT id, version FROM cookie_sessions WHERE id = ?`).get(slotId);
        if (slot) {
          db.prepare(`
            UPDATE cookie_sessions
            SET last_report_reason = ?, last_reported_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), report_count = report_count + 1
            WHERE id = ?
          `).run(reason, slotId);
          queued = Number(slot.version) <= version;
        }
      }
      return { queued };
    },

    listExpiryReports(limit = 100) {
      return db.prepare(`
        SELECT r.*, u.email AS user_email
        FROM expiry_reports r
        LEFT JOIN users u ON u.id = r.user_id
        ORDER BY r.id DESC
        LIMIT ?
      `).all(limit);
    },

    clearExpiryReports() {
      db.prepare(`DELETE FROM expiry_reports`).run();
      db.prepare(`UPDATE cookie_sessions SET report_count = 0, last_report_reason = ''`).run();
    },

    listLedger({ kind = '', userId = 0, limit = 100 } = {}) {
      const conditions = [];
      const params = [];
      if (kind) { conditions.push('l.kind = ?'); params.push(kind); }
      if (userId > 0) { conditions.push('l.user_id = ?'); params.push(userId); }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      return db.prepare(`
        SELECT l.*, u.email AS user_email, u.name AS user_name
        FROM credit_ledger l
        JOIN users u ON u.id = l.user_id
        ${where}
        ORDER BY l.id DESC
        LIMIT ?
      `).all(...params, limit);
    },

    listUserLedger(userId, limit = 50) {
      return db.prepare(`SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(userId, limit);
    },

    chargeCredits({ userId, chargeId, isDownload4k, model, cost, assertEligibleFn }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = db.prepare(`SELECT * FROM credit_ledger WHERE charge_id = ?`).get(chargeId);
        const freshUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
        assertEligibleFn(freshUser);

        if (existing) {
          if (existing.user_id !== freshUser.id) throw new HttpError(409, 'Charge ID conflict.');
          db.exec('COMMIT');
          return { duplicate: true, user: freshUser, deducted: Math.abs(Number(existing.amount || 0)) };
        }

        if (freshUser.credit_plan === 'unlimited') {
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, ?, ?, ?, 0, NULL, ?)
          `).run(
            freshUser.id,
            chargeId,
            isDownload4k ? 'download_4k' : 'generation',
            model,
            isDownload4k ? '4K download (Unlimited)' : `Video generation (${model}, Unlimited)`
          );
          db.exec('COMMIT');
          return { duplicate: false, user: freshUser, deducted: 0 };
        }

        const currentBalance = Number(freshUser.credit_balance ?? 0);
        if (currentBalance < cost) {
          throw new HttpError(402, 'Insufficient Pakflow credits. Please upgrade or top up your account.');
        }
        const newBalance = currentBalance - cost;
        db.prepare(`
          UPDATE users SET credit_balance = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
        `).run(newBalance, freshUser.id);
        db.prepare(`
          INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          freshUser.id,
          chargeId,
          isDownload4k ? 'download_4k' : 'generation',
          model,
          -cost,
          newBalance,
          isDownload4k ? '4K video download' : `Video generation (${model})`
        );
        db.exec('COMMIT');
        const updatedUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(freshUser.id);
        return { duplicate: false, user: updatedUser, deducted: cost };
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }
    },

    adjustUserCredits({ userId, mode, delta, note, adminEmail }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
        if (!user) throw new HttpError(404, 'User not found.');
        const planInfo = PLAN_DEFAULTS[user.credit_plan] || PLAN_DEFAULTS.credits_45000;

        if (mode === 'reset_plan') {
          const nextBal = planInfo.unlimited ? null : planInfo.credits;
          db.prepare(`
            UPDATE users SET credit_balance = ?, plan_credits = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
          `).run(nextBal, nextBal, userId);
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
          `).run(userId, nextBal ?? 0, nextBal, note || `Reset balance to ${planInfo.label} by ${adminEmail}`);
        } else {
          if (planInfo.unlimited) {
            throw new HttpError(400, 'User is on Unlimited plan. Switch to a numeric plan first to adjust credits.');
          }
          if (!Number.isInteger(delta) || delta === 0) {
            throw new HttpError(400, 'Credit delta must be a non-zero whole number.');
          }
          const current = Number(user.credit_balance ?? 0);
          const nextBal = Math.max(0, current + delta);
          const actualDelta = nextBal - current;
          db.prepare(`
            UPDATE users SET credit_balance = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
          `).run(nextBal, userId);
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, NULL, 'admin_adjust', NULL, ?, ?, ?)
          `).run(userId, actualDelta, nextBal, note || `Manual adjustment (${actualDelta > 0 ? '+' : ''}${actualDelta}) by ${adminEmail}`);
        }
        db.exec('COMMIT');
        return this.getUserById(userId);
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }
    },

    getOverviewData() {
      const allUsers = db.prepare(`SELECT * FROM users`).all();
      const slotsStats = db.prepare(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
        FROM cookie_sessions
      `).get();
      const usageStats = db.prepare(`
        SELECT
          COUNT(*) AS totalCharges,
          COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS totalCreditsSpent,
          SUM(CASE WHEN kind = 'generation' THEN 1 ELSE 0 END) AS totalVideos,
          SUM(CASE WHEN kind = 'download_4k' THEN 1 ELSE 0 END) AS total4kDownloads
        FROM credit_ledger
        WHERE kind IN ('generation', 'download_4k')
      `).get();
      const reportsCount = db.prepare(`SELECT COUNT(*) AS cnt FROM expiry_reports`).get();
      const recentLedger = this.listLedger({ limit: 15 });
      return { allUsers, slotsStats, usageStats, reportsCount: reportsCount?.cnt || 0, recentLedger };
    }
  };
}

module.exports = { createSqliteStore };
