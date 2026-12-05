'use strict';

const { HttpError } = require('../http');
const { PLAN_DEFAULTS, DEFAULT_TARIFFS } = require('../security');

function nowIso() {
  return new Date().toISOString();
}

function normalizeUserRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name || ''),
    email: String(row.email || '').toLowerCase(),
    password_hash: String(row.password_hash || ''),
    role: String(row.role || 'member'),
    status: String(row.status || 'active'),
    credit_plan: String(row.credit_plan || 'credits_45000'),
    credit_balance: row.credit_balance === null || row.credit_balance === undefined ? null : Number(row.credit_balance),
    plan_credits: row.plan_credits === null || row.plan_credits === undefined ? null : Number(row.plan_credits),
    expires_at: row.expires_at ? String(row.expires_at) : null,
    max_devices: Number(row.max_devices || 1),
    active_slot_id: row.active_slot_id === null || row.active_slot_id === undefined ? null : Number(row.active_slot_id),
    assigned_slot_id: row.assigned_slot_id === null || row.assigned_slot_id === undefined ? null : Number(row.assigned_slot_id),
    notes: String(row.notes || ''),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || '')
  };
}

function normalizeCookieRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name || ''),
    ...(row.cookies_json !== undefined ? { cookies_json: String(row.cookies_json || '[]') } : {}),
    cookie_count: Number(row.cookie_count || 0),
    version: Number(row.version || 1),
    status: String(row.status || 'active'),
    earliest_expiry: row.earliest_expiry === null || row.earliest_expiry === undefined ? null : Number(row.earliest_expiry),
    notes: String(row.notes || ''),
    last_report_reason: String(row.last_report_reason || ''),
    last_reported_at: row.last_reported_at ? String(row.last_reported_at) : null,
    report_count: Number(row.report_count || 0),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || '')
  };
}

function normalizeLedgerRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    charge_id: row.charge_id ? String(row.charge_id) : null,
    kind: String(row.kind || ''),
    model: row.model ? String(row.model) : null,
    amount: Number(row.amount || 0),
    balance_after: row.balance_after === null || row.balance_after === undefined ? null : Number(row.balance_after),
    note: String(row.note || ''),
    created_at: String(row.created_at || ''),
    ...(row.user_email !== undefined ? { user_email: row.user_email || null } : {}),
    ...(row.user_name !== undefined ? { user_name: row.user_name || null } : {})
  };
}

function createMysqlStore({ mysqlPromise, mysqlConfig, pool: injectedPool = null, defaults = null }) {
  const pool = injectedPool || mysqlPromise.createPool({
    host: mysqlConfig.host,
    port: Number(mysqlConfig.port || 3306),
    user: mysqlConfig.user,
    password: mysqlConfig.password,
    database: mysqlConfig.database,
    ...(mysqlConfig.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: 10000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    decimalNumbers: true
  });

  let readyPromise = null;
  let initialized = false;
  let pendingDefaults = defaults;

  async function runInit() {
    const schemaStatements = [
      `CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL DEFAULT '',
        email VARCHAR(191) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(16) NOT NULL DEFAULT 'member',
        status VARCHAR(16) NOT NULL DEFAULT 'active',
        credit_plan VARCHAR(32) NOT NULL DEFAULT 'credits_45000',
        credit_balance BIGINT NULL,
        plan_credits BIGINT NULL,
        expires_at VARCHAR(40) NULL,
        max_devices INT NOT NULL DEFAULT 1,
        active_slot_id INT NULL,
        assigned_slot_id INT NULL,
        notes TEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS sessions (
        token VARCHAR(191) PRIMARY KEY,
        user_id INT NOT NULL,
        kind VARCHAR(16) NOT NULL DEFAULT 'extension',
        device_id VARCHAR(191) NOT NULL DEFAULT '',
        user_agent VARCHAR(350) NOT NULL DEFAULT '',
        ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at VARCHAR(40) NOT NULL,
        last_seen_at VARCHAR(40) NOT NULL,
        expires_at VARCHAR(40) NOT NULL,
        INDEX idx_sessions_user_id (user_id),
        CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS user_devices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        device_id VARCHAR(191) NOT NULL,
        last_ip VARCHAR(64) NOT NULL DEFAULT '',
        first_seen_at VARCHAR(40) NOT NULL,
        last_seen_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uniq_user_device (user_id, device_id),
        CONSTRAINT fk_devices_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS cookie_sessions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        cookies_json LONGTEXT NOT NULL,
        cookie_count INT NOT NULL DEFAULT 0,
        version INT NOT NULL DEFAULT 1,
        status VARCHAR(16) NOT NULL DEFAULT 'active',
        earliest_expiry BIGINT NULL,
        notes TEXT NOT NULL,
        last_report_reason VARCHAR(350) NOT NULL DEFAULT '',
        last_reported_at VARCHAR(40) NULL,
        report_count INT NOT NULL DEFAULT 0,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS credit_ledger (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        charge_id VARCHAR(191) NULL UNIQUE,
        kind VARCHAR(32) NOT NULL,
        model VARCHAR(64) NULL,
        amount BIGINT NOT NULL,
        balance_after BIGINT NULL,
        note TEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_ledger_user_created (user_id, id),
        CONSTRAINT fk_ledger_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS expiry_reports (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NULL,
        slot_key VARCHAR(64) NOT NULL,
        version INT NOT NULL DEFAULT 0,
        reason VARCHAR(350) NOT NULL DEFAULT '',
        created_at VARCHAR(40) NOT NULL,
        CONSTRAINT fk_reports_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS settings (
        \`key\` VARCHAR(191) PRIMARY KEY,
        value_json LONGTEXT NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    ];

    const conn = await pool.getConnection();
    try {
      for (const sql of schemaStatements) {
        await conn.query(sql);
      }
      if (pendingDefaults) {
        const now = nowIso();
        for (const [k, v] of Object.entries(pendingDefaults.defaultSettings || {})) {
          await conn.execute(
            `INSERT IGNORE INTO settings (\`key\`, value_json, updated_at) VALUES (?, ?, ?)`,
            [k, JSON.stringify(v), now]
          );
        }
        const [admins] = await conn.query(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`);
        if (!admins.length && pendingDefaults.admin) {
          await conn.execute(
            `INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes, created_at, updated_at)
             VALUES (?, ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Bootstrap administrator account', ?, ?)`,
            [
              pendingDefaults.admin.name,
              String(pendingDefaults.admin.email).trim().toLowerCase(),
              pendingDefaults.admin.passwordHash,
              now,
              now
            ]
          );
        }
        const [tariffRows] = await conn.execute(`SELECT value_json FROM settings WHERE \`key\` = 'tariffs'`);
        if (tariffRows.length) {
          try {
            const existingTariffs = JSON.parse(tariffRows[0].value_json);
            const mc = existingTariffs && existingTariffs.modelCosts;
            if (mc && mc.omni_flash === 12 && mc.veo_lite === 4 && mc.veo_fast === 10 && mc.veo_quality === 100) {
              const updatedTariffs = {
                modelCosts: { omni_flash: 12, veo_lite: 12, veo_fast: 12, veo_quality: 12 },
                downloadCosts: existingTariffs.downloadCosts || DEFAULT_TARIFFS.downloadCosts
              };
              await conn.execute(
                `UPDATE settings SET value_json = ?, updated_at = ? WHERE \`key\` = 'tariffs'`,
                [JSON.stringify(updatedTariffs), nowIso()]
              );
            }
          } catch { /* ignore invalid json */ }
        }
      }
      initialized = true;
    } finally {
      conn.release();
    }
  }

  async function ensureReady() {
    if (initialized) return;
    if (!readyPromise) {
      readyPromise = runInit().catch(err => {
        readyPromise = null;
        throw err;
      });
    }
    await readyPromise;
  }

  // Begin initializing eagerly in background so server.listen() stays instant
  ensureReady().catch(err => {
    console.error('[mysql] Initial connection error:', err.message);
  });

  async function withTransaction(fn) {
    await ensureReady();
    const conn = await pool.getConnection();
    await conn.beginTransaction();
    try {
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      try { await conn.rollback(); } catch { /* noop */ }
      throw err;
    } finally {
      conn.release();
    }
  }

  return {
    driver: 'mysql',

    async ready() {
      await ensureReady();
    },

    async close() {
      await pool.end();
    },

    seedDefaults(defs) {
      pendingDefaults = defs;
    },

    async getSetting(key, fallback = null) {
      await ensureReady();
      const [rows] = await pool.execute(`SELECT value_json FROM settings WHERE \`key\` = ?`, [key]);
      if (!rows.length) return fallback;
      try { return JSON.parse(rows[0].value_json); } catch { return fallback; }
    },

    async setSetting(key, value) {
      await ensureReady();
      const now = nowIso();
      await pool.execute(
        `INSERT INTO settings (\`key\`, value_json, updated_at)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE value_json = VALUES(value_json), updated_at = VALUES(updated_at)`,
        [key, JSON.stringify(value), now]
      );
    },

    async getUserById(id) {
      await ensureReady();
      const [rows] = await pool.execute(`SELECT * FROM users WHERE id = ?`, [Number(id)]);
      return normalizeUserRow(rows[0]);
    },

    async getUserByEmail(email) {
      await ensureReady();
      const clean = String(email || '').trim().toLowerCase();
      const [rows] = await pool.execute(`SELECT * FROM users WHERE email = ? LIMIT 1`, [clean]);
      return normalizeUserRow(rows[0]);
    },

    async listUsersWithCounts() {
      await ensureReady();
      const now = nowIso();
      const [rows] = await pool.query(`SELECT * FROM users ORDER BY id DESC`);
      const [devCounts] = await pool.query(`SELECT user_id, COUNT(*) AS cnt FROM user_devices GROUP BY user_id`);
      const [sessCounts] = await pool.execute(
        `SELECT user_id, COUNT(*) AS cnt FROM sessions WHERE kind != 'admin' AND expires_at > ? GROUP BY user_id`,
        [now]
      );
      const devMap = new Map(devCounts.map(r => [Number(r.user_id), Number(r.cnt)]));
      const sessMap = new Map(sessCounts.map(r => [Number(r.user_id), Number(r.cnt)]));
      return rows.map(r => {
        const user = normalizeUserRow(r);
        return {
          user,
          deviceCount: devMap.get(user.id) || 0,
          activeSessionCount: sessMap.get(user.id) || 0
        };
      });
    },

    async getUserCounts(userId) {
      await ensureReady();
      const now = nowIso();
      const uid = Number(userId);
      const [dev] = await pool.execute(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`, [uid]);
      const [sess] = await pool.execute(
        `SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND kind != 'admin' AND expires_at > ?`,
        [uid, now]
      );
      return {
        deviceCount: Number(dev[0]?.cnt || 0),
        activeSessionCount: Number(sess[0]?.cnt || 0)
      };
    },

    async createUser({ name, email, passwordHash, role, status, creditPlan, creditBalance, planCredits, expiresAt, maxDevices, assignedSlotId, notes, ledgerNote }) {
      const createdId = await withTransaction(async conn => {
        const now = nowIso();
        let res;
        try {
          [res] = await conn.execute(
            `INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, assigned_slot_id, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              name,
              String(email).trim().toLowerCase(),
              passwordHash,
              role,
              status,
              creditPlan,
              creditBalance,
              planCredits,
              expiresAt,
              maxDevices,
              assignedSlotId,
              notes || '',
              now,
              now
            ]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            throw new HttpError(409, 'A user with this email already exists.');
          }
          throw err;
        }
        const uid = Number(res.insertId);
        await conn.execute(
          `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
           VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?, ?)`,
          [uid, creditBalance ?? 0, creditBalance, ledgerNote || '', now]
        );
        return uid;
      });
      return this.getUserById(createdId);
    },

    async updateUser(id, fields, ledgerNote = null) {
      const uid = Number(id);
      await withTransaction(async conn => {
        const now = nowIso();
        await conn.execute(
          `UPDATE users SET
             name = ?, email = ?, password_hash = ?, role = ?, status = ?,
             credit_plan = ?, credit_balance = ?, plan_credits = ?,
             expires_at = ?, max_devices = ?, assigned_slot_id = ?, notes = ?, updated_at = ?
           WHERE id = ?`,
          [
            fields.name,
            String(fields.email).trim().toLowerCase(),
            fields.passwordHash,
            fields.role,
            fields.status,
            fields.creditPlan,
            fields.creditBalance,
            fields.planCredits,
            fields.expiresAt,
            fields.maxDevices,
            fields.assignedSlotId,
            fields.notes || '',
            now,
            uid
          ]
        );
        if (ledgerNote) {
          await conn.execute(
            `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
             VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?, ?)`,
            [uid, fields.creditBalance ?? 0, fields.creditBalance, ledgerNote, now]
          );
        }
      });
      return this.getUserById(uid);
    },

    async deleteUser(id) {
      await ensureReady();
      await pool.execute(`DELETE FROM users WHERE id = ?`, [Number(id)]);
    },

    async setUserActiveSlot(userId, slotId) {
      await ensureReady();
      await pool.execute(`UPDATE users SET active_slot_id = ?, updated_at = ? WHERE id = ?`, [Number(slotId), nowIso(), Number(userId)]);
    },

    async updatePasswordById(userId, passwordHash) {
      await ensureReady();
      await pool.execute(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`, [passwordHash, nowIso(), Number(userId)]);
    },

    async resetAdminCredentials({ email, passwordHash, name }) {
      await ensureReady();
      const cleanEmail = String(email).trim().toLowerCase();
      const existing = await this.getUserByEmail(cleanEmail);
      const now = nowIso();
      if (existing) {
        await pool.execute(
          `UPDATE users SET password_hash = ?, role = 'admin', status = 'active', updated_at = ? WHERE id = ?`,
          [passwordHash, now, existing.id]
        );
        return { created: false, email: cleanEmail };
      }
      await pool.execute(
        `INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Reset CLI admin', ?, ?)`,
        [name, cleanEmail, passwordHash, now, now]
      );
      return { created: true, email: cleanEmail };
    },

    async createSession({ token, userId, kind, deviceId, userAgent, ip, expiresAt }) {
      await ensureReady();
      const now = nowIso();
      await pool.execute(
        `INSERT INTO sessions (token, user_id, kind, device_id, user_agent, ip, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [token, Number(userId), kind, deviceId || '', userAgent || '', ip || '', now, now, expiresAt]
      );
    },

    async getSessionUser(token) {
      if (!token) return null;
      await ensureReady();
      const [rows] = await pool.execute(
        `SELECT
           s.token AS session_token,
           s.kind AS session_kind,
           s.device_id AS session_device_id,
           s.expires_at AS session_expires_at,
           u.*
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token = ?`,
        [token]
      );
      if (!rows.length) return null;
      const row = rows[0];
      if (Date.parse(row.session_expires_at) <= Date.now()) {
        await pool.execute(`DELETE FROM sessions WHERE token = ?`, [token]);
        return null;
      }
      await pool.execute(`UPDATE sessions SET last_seen_at = ? WHERE token = ?`, [nowIso(), token]);
      return {
        ...normalizeUserRow(row),
        session_token: String(row.session_token),
        session_kind: String(row.session_kind),
        session_device_id: String(row.session_device_id || ''),
        session_expires_at: String(row.session_expires_at)
      };
    },

    async deleteSession(token) {
      await ensureReady();
      await pool.execute(`DELETE FROM sessions WHERE token = ?`, [token]);
    },

    async revokeUserSessions(userId) {
      await ensureReady();
      await pool.execute(`DELETE FROM sessions WHERE user_id = ? AND kind != 'admin'`, [Number(userId)]);
    },

    async listUserDevices(userId) {
      await ensureReady();
      const [rows] = await pool.execute(
        `SELECT * FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
        [Number(userId)]
      );
      return rows.map(r => ({
        id: Number(r.id),
        user_id: Number(r.user_id),
        device_id: String(r.device_id),
        last_ip: String(r.last_ip || ''),
        first_seen_at: String(r.first_seen_at || ''),
        last_seen_at: String(r.last_seen_at || '')
      }));
    },

    async listUserSessions(userId) {
      await ensureReady();
      const [rows] = await pool.execute(
        `SELECT token, kind, device_id, user_agent, ip, created_at, last_seen_at, expires_at
         FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
        [Number(userId)]
      );
      return rows;
    },

    async registerUserDevice(user, deviceId, ip = '') {
      const cleanId = String(deviceId || '').trim();
      if (!cleanId) return;
      await withTransaction(async conn => {
        const now = nowIso();
        const uid = Number(user.id);
        const [existing] = await conn.execute(
          `SELECT id FROM user_devices WHERE user_id = ? AND device_id = ? FOR UPDATE`,
          [uid, cleanId]
        );
        if (existing.length) {
          await conn.execute(
            `UPDATE user_devices SET last_ip = ?, last_seen_at = ? WHERE id = ?`,
            [ip || '', now, existing[0].id]
          );
          return;
        }
        const [countRows] = await conn.execute(
          `SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ? FOR UPDATE`,
          [uid]
        );
        const maxDevices = Math.max(1, Number(user.max_devices || 1));
        if (Number(countRows[0]?.cnt || 0) >= maxDevices) {
          throw new HttpError(
            403,
            `Device limit reached (${maxDevices} device${maxDevices === 1 ? '' : 's'} allowed). Ask your admin to reset devices.`
          );
        }
        await conn.execute(
          `INSERT INTO user_devices (user_id, device_id, last_ip, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`,
          [uid, cleanId, ip || '', now, now]
        );
      });
    },

    async resetUserDevices(userId, deviceId = null, revokeSessions = false) {
      await ensureReady();
      const uid = Number(userId);
      if (deviceId) {
        await pool.execute(`DELETE FROM user_devices WHERE user_id = ? AND device_id = ?`, [uid, String(deviceId)]);
      } else {
        await pool.execute(`DELETE FROM user_devices WHERE user_id = ?`, [uid]);
      }
      if (revokeSessions) {
        await this.revokeUserSessions(uid);
      }
    },

    async listCookieSessionsSummary() {
      await ensureReady();
      const [rows] = await pool.query(`
        SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
        FROM cookie_sessions
        ORDER BY id ASC
      `);
      return rows.map(normalizeCookieRow);
    },

    async listActiveCookieSlots(assignedSlotId = null) {
      await ensureReady();
      if (assignedSlotId) {
        const [rows] = await pool.execute(
          `SELECT id, name, version, cookie_count, status, earliest_expiry
           FROM cookie_sessions
           WHERE id = ? AND status = 'active'`,
          [Number(assignedSlotId)]
        );
        return rows.map(normalizeCookieRow);
      }
      const [rows] = await pool.query(`
        SELECT id, name, version, cookie_count, status, earliest_expiry
        FROM cookie_sessions
        WHERE status = 'active'
        ORDER BY id ASC
      `);
      return rows.map(normalizeCookieRow);
    },

    async getCookieSessionById(id) {
      await ensureReady();
      const [rows] = await pool.execute(`SELECT * FROM cookie_sessions WHERE id = ?`, [Number(id)]);
      return normalizeCookieRow(rows[0]);
    },

    async getActiveCookieSessionById(id) {
      await ensureReady();
      const [rows] = await pool.execute(
        `SELECT * FROM cookie_sessions WHERE id = ? AND status = 'active'`,
        [Number(id)]
      );
      return normalizeCookieRow(rows[0]);
    },

    async createCookieSession({ name, cookiesJson, cookieCount, status, earliestExpiry, notes }) {
      await ensureReady();
      const now = nowIso();
      const [res] = await pool.execute(
        `INSERT INTO cookie_sessions (name, cookies_json, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, '', NULL, 0, ?, ?)`,
        [name, cookiesJson, cookieCount, status, earliestExpiry, notes || '', now, now]
      );
      return this.getCookieSessionById(res.insertId);
    },

    async updateCookieSession(id, { name, cookiesJson, cookieCount, version, status, earliestExpiry, notes, clearReports }) {
      await ensureReady();
      const cid = Number(id);
      const now = nowIso();
      await pool.execute(
        `UPDATE cookie_sessions SET
           name = ?, cookies_json = ?, cookie_count = ?, version = ?, status = ?,
           earliest_expiry = ?, notes = ?,
           last_report_reason = CASE WHEN ? = 1 THEN '' ELSE last_report_reason END,
           report_count = CASE WHEN ? = 1 THEN 0 ELSE report_count END,
           updated_at = ?
         WHERE id = ?`,
        [name, cookiesJson, cookieCount, version, status, earliestExpiry, notes || '', clearReports ? 1 : 0, clearReports ? 1 : 0, now, cid]
      );
      return this.getCookieSessionById(cid);
    },

    async deleteCookieSession(id) {
      const cid = Number(id);
      await withTransaction(async conn => {
        await conn.execute(`UPDATE users SET assigned_slot_id = NULL WHERE assigned_slot_id = ?`, [cid]);
        await conn.execute(`UPDATE users SET active_slot_id = NULL WHERE active_slot_id = ?`, [cid]);
        await conn.execute(`DELETE FROM cookie_sessions WHERE id = ?`, [cid]);
      });
    },

    async recordExpiryReport({ userId, slotKey, version, reason }) {
      await ensureReady();
      const now = nowIso();
      await pool.execute(
        `INSERT INTO expiry_reports (user_id, slot_key, version, reason, created_at) VALUES (?, ?, ?, ?, ?)`,
        [userId ? Number(userId) : null, slotKey, Number(version || 0), reason || '', now]
      );
      const slotId = Number(slotKey);
      let queued = false;
      if (Number.isInteger(slotId) && slotId > 0) {
        const [slots] = await pool.execute(`SELECT id, version FROM cookie_sessions WHERE id = ?`, [slotId]);
        if (slots.length) {
          await pool.execute(
            `UPDATE cookie_sessions
             SET last_report_reason = ?, last_reported_at = ?, report_count = report_count + 1
             WHERE id = ?`,
            [reason || '', now, slotId]
          );
          queued = Number(slots[0].version) <= Number(version || 0);
        }
      }
      return { queued };
    },

    async listExpiryReports(limit = 100) {
      await ensureReady();
      const lim = Math.max(1, Math.min(500, Math.floor(Number(limit || 100))));
      const [rows] = await pool.query(`
        SELECT r.*, u.email AS user_email
        FROM expiry_reports r
        LEFT JOIN users u ON u.id = r.user_id
        ORDER BY r.id DESC
        LIMIT ${lim}
      `);
      return rows;
    },

    async clearExpiryReports() {
      await ensureReady();
      await pool.query(`DELETE FROM expiry_reports`);
      await pool.query(`UPDATE cookie_sessions SET report_count = 0, last_report_reason = ''`);
    },

    async listLedger({ kind = '', userId = 0, limit = 100 } = {}) {
      await ensureReady();
      const lim = Math.max(1, Math.min(500, Math.floor(Number(limit || 100))));
      const conditions = [];
      const params = [];
      if (kind) { conditions.push('l.kind = ?'); params.push(kind); }
      if (Number(userId) > 0) { conditions.push('l.user_id = ?'); params.push(Number(userId)); }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const [rows] = await pool.execute(`
        SELECT l.*, u.email AS user_email, u.name AS user_name
        FROM credit_ledger l
        JOIN users u ON u.id = l.user_id
        ${where}
        ORDER BY l.id DESC
        LIMIT ${lim}
      `, params);
      return rows.map(normalizeLedgerRow);
    },

    async listUserLedger(userId, limit = 50) {
      await ensureReady();
      const lim = Math.max(1, Math.min(500, Math.floor(Number(limit || 50))));
      const [rows] = await pool.execute(
        `SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ${lim}`,
        [Number(userId)]
      );
      return rows.map(normalizeLedgerRow);
    },

    async chargeCredits({ userId, chargeId, isDownload4k, model, cost, assertEligibleFn }) {
      return withTransaction(async conn => {
        const uid = Number(userId);
        // Lock user row first so concurrent identical chargeIds serialize cleanly
        const [userRows] = await conn.execute(`SELECT * FROM users WHERE id = ? FOR UPDATE`, [uid]);
        const freshUser = normalizeUserRow(userRows[0]);
        assertEligibleFn(freshUser);

        const [existingRows] = await conn.execute(`SELECT * FROM credit_ledger WHERE charge_id = ?`, [chargeId]);
        if (existingRows.length) {
          const existing = normalizeLedgerRow(existingRows[0]);
          if (existing.user_id !== freshUser.id) throw new HttpError(409, 'Charge ID conflict.');
          return { duplicate: true, user: freshUser, deducted: Math.abs(Number(existing.amount || 0)) };
        }

        const now = nowIso();
        if (freshUser.credit_plan === 'unlimited') {
          await conn.execute(
            `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
             VALUES (?, ?, ?, ?, 0, NULL, ?, ?)`,
            [
              freshUser.id,
              chargeId,
              isDownload4k ? 'download_4k' : 'generation',
              model,
              isDownload4k ? '4K download (Unlimited)' : `Video generation (${model}, Unlimited)`,
              now
            ]
          );
          return { duplicate: false, user: freshUser, deducted: 0 };
        }

        const currentBalance = Number(freshUser.credit_balance ?? 0);
        if (currentBalance < cost) {
          throw new HttpError(402, 'Insufficient Pakflow credits. Please upgrade or top up your account.');
        }
        const newBalance = currentBalance - cost;
        await conn.execute(`UPDATE users SET credit_balance = ?, updated_at = ? WHERE id = ?`, [newBalance, now, freshUser.id]);
        await conn.execute(
          `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            freshUser.id,
            chargeId,
            isDownload4k ? 'download_4k' : 'generation',
            model,
            -cost,
            newBalance,
            isDownload4k ? '4K video download' : `Video generation (${model})`,
            now
          ]
        );
        const [updatedRows] = await conn.execute(`SELECT * FROM users WHERE id = ?`, [freshUser.id]);
        return { duplicate: false, user: normalizeUserRow(updatedRows[0]), deducted: cost };
      });
    },

    async adjustUserCredits({ userId, mode, delta, note, adminEmail }) {
      const uid = Number(userId);
      return withTransaction(async conn => {
        const [userRows] = await conn.execute(`SELECT * FROM users WHERE id = ? FOR UPDATE`, [uid]);
        const user = normalizeUserRow(userRows[0]);
        if (!user) throw new HttpError(404, 'User not found.');
        const planInfo = PLAN_DEFAULTS[user.credit_plan] || PLAN_DEFAULTS.credits_45000;
        const now = nowIso();

        if (mode === 'reset_plan') {
          const nextBal = planInfo.unlimited ? null : planInfo.credits;
          await conn.execute(
            `UPDATE users SET credit_balance = ?, plan_credits = ?, updated_at = ? WHERE id = ?`,
            [nextBal, nextBal, now, uid]
          );
          await conn.execute(
            `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
             VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?, ?)`,
            [uid, nextBal ?? 0, nextBal, note || `Reset balance to ${planInfo.label} by ${adminEmail}`, now]
          );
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
          await conn.execute(`UPDATE users SET credit_balance = ?, updated_at = ? WHERE id = ?`, [nextBal, now, uid]);
          await conn.execute(
            `INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note, created_at)
             VALUES (?, NULL, 'admin_adjust', NULL, ?, ?, ?, ?)`,
            [uid, actualDelta, nextBal, note || `Manual adjustment (${actualDelta > 0 ? '+' : ''}${actualDelta}) by ${adminEmail}`, now]
          );
        }
        const [updatedRows] = await conn.execute(`SELECT * FROM users WHERE id = ?`, [uid]);
        return normalizeUserRow(updatedRows[0]);
      });
    },

    async getOverviewData() {
      await ensureReady();
      const [allUserRows] = await pool.query(`SELECT * FROM users`);
      const [slotRows] = await pool.query(`
        SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active
        FROM cookie_sessions
      `);
      const [usageRows] = await pool.query(`
        SELECT
          COUNT(*) AS totalCharges,
          COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS totalCreditsSpent,
          COALESCE(SUM(CASE WHEN kind = 'generation' THEN 1 ELSE 0 END), 0) AS totalVideos,
          COALESCE(SUM(CASE WHEN kind = 'download_4k' THEN 1 ELSE 0 END), 0) AS total4kDownloads
        FROM credit_ledger
        WHERE kind IN ('generation', 'download_4k')
      `);
      const [reportRows] = await pool.query(`SELECT COUNT(*) AS cnt FROM expiry_reports`);
      const recentLedger = await this.listLedger({ limit: 15 });

      return {
        allUsers: allUserRows.map(normalizeUserRow),
        slotsStats: {
          total: Number(slotRows[0]?.total || 0),
          active: Number(slotRows[0]?.active || 0)
        },
        usageStats: {
          totalCharges: Number(usageRows[0]?.totalCharges || 0),
          totalCreditsSpent: Number(usageRows[0]?.totalCreditsSpent || 0),
          totalVideos: Number(usageRows[0]?.totalVideos || 0),
          total4kDownloads: Number(usageRows[0]?.total4kDownloads || 0)
        },
        reportsCount: Number(reportRows[0]?.cnt || 0),
        recentLedger
      };
    }
  };
}

module.exports = { createMysqlStore };
