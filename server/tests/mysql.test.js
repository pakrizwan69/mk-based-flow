'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { getConfig } = require('../src/config');
const { createApp } = require('../src/app');

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

/**
 * Translates mysqlStore's MySQL DDL & DML into SQLite-compatible SQL so the
 * full mysqlStore code path (async pool, transactions, FOR UPDATE serialization,
 * ON DUPLICATE KEY UPDATE, INSERT IGNORE, parameter binding, row normalization)
 * can be exercised end-to-end through real HTTP requests without needing a live
 * mysqld daemon in CI.
 */
function createSqliteBackedMysqlPool() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  let txLock = Promise.resolve();

  function translateSql(rawSql) {
    let sql = rawSql.trim().replace(/`key`/g, 'setting_key');
    if (/^CREATE TABLE/i.test(sql)) {
      sql = sql
        .replace(/\bINT AUTO_INCREMENT PRIMARY KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace(/\bBIGINT\b/gi, 'INTEGER')
        .replace(/\bLONGTEXT\b/gi, 'TEXT')
        .replace(/\bVARCHAR\(\d+\)/gi, 'TEXT')
        .replace(/,\s*INDEX\s+[a-z0-9_]+\s*\([^)]+\)/gi, '')
        .replace(/,\s*CONSTRAINT\s+[a-z0-9_]+\s+FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s+([a-z0-9_]+)\(([^)]+)\)(?:\s+ON DELETE\s+(?:CASCADE|SET NULL))?/gi, '')
        .replace(/,\s*UNIQUE KEY\s+[a-z0-9_]+\s*\(([^)]+)\)/gi, ', UNIQUE ($1)')
        .replace(/\)\s*ENGINE=InnoDB[^;]*/gi, ')');
      return sql;
    }
    sql = sql.replace(/INSERT IGNORE INTO settings/gi, 'INSERT OR IGNORE INTO settings');
    sql = sql.replace(
      /ON DUPLICATE KEY UPDATE value_json = VALUES\(value_json\), updated_at = VALUES\(updated_at\)/gi,
      'ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
    );
    sql = sql.replace(/\s+FOR UPDATE\b/gi, '');
    return sql;
  }

  function runSql(rawSql, params = []) {
    const sql = translateSql(rawSql);

    if (/^(?:SELECT|SHOW|PRAGMA)\b/i.test(sql)) {
      const rows = sqlite.prepare(sql).all(...params);
      return [rows, []];
    }
    if (/^CREATE TABLE/i.test(sql)) {
      sqlite.exec(sql);
      return [{ affectedRows: 0 }, []];
    }
    try {
      const info = sqlite.prepare(sql).run(...params);
      return [{ insertId: Number(info.lastInsertRowid || 0), affectedRows: Number(info.changes || 0) }, []];
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        err.code = 'ER_DUP_ENTRY';
      }
      throw err;
    }
  }

  return {
    async query(sql, params = []) {
      return runSql(sql, params);
    },
    async execute(sql, params = []) {
      return runSql(sql, params);
    },
    async getConnection() {
      let releaseLock;
      let inTx = false;
      return {
        async query(sql, params = []) {
          return runSql(sql, params);
        },
        async execute(sql, params = []) {
          return runSql(sql, params);
        },
        async beginTransaction() {
          const prev = txLock;
          let resolveNext;
          txLock = new Promise(r => { resolveNext = r; });
          releaseLock = resolveNext;
          await prev;
          sqlite.exec('BEGIN IMMEDIATE');
          inTx = true;
        },
        async commit() {
          if (inTx) { sqlite.exec('COMMIT'); inTx = false; }
        },
        async rollback() {
          if (inTx) { sqlite.exec('ROLLBACK'); inTx = false; }
        },
        release() {
          if (inTx) {
            try { sqlite.exec('ROLLBACK'); } catch { /* noop */ }
            inTx = false;
          }
          if (releaseLock) {
            const done = releaseLock;
            releaseLock = null;
            done();
          }
        }
      };
    },
    async end() {
      sqlite.close();
    }
  };
}

test('config parses MYSQL_* and MYSQL_URL env variables accurately', () => {
  const prevEnv = { ...process.env };
  try {
    process.env.MYSQL_URL = 'mysql://u123_pak:p%40ssword@mysql.hostinger.local:3307/u123_db?ssl=true';
    const cfgFromUrl = getConfig();
    assert.equal(cfgFromUrl.mysql.configured, true);
    assert.equal(cfgFromUrl.mysql.host, 'mysql.hostinger.local');
    assert.equal(cfgFromUrl.mysql.port, 3307);
    assert.equal(cfgFromUrl.mysql.user, 'u123_pak');
    assert.equal(cfgFromUrl.mysql.password, 'p@ssword');
    assert.equal(cfgFromUrl.mysql.database, 'u123_db');
    assert.equal(cfgFromUrl.mysql.ssl, true);

    delete process.env.MYSQL_URL;
    process.env.MYSQL_HOST = 'localhost';
    process.env.MYSQL_USER = 'pakflow_user';
    process.env.MYSQL_PASSWORD = 'secret';
    process.env.MYSQL_DATABASE = 'pakflow_db';
    const cfgFromParts = getConfig();
    assert.equal(cfgFromParts.mysql.configured, true);
    assert.equal(cfgFromParts.mysql.host, 'localhost');
    assert.equal(cfgFromParts.mysql.port, 3306);
    assert.equal(cfgFromParts.mysql.user, 'pakflow_user');
    assert.equal(cfgFromParts.mysql.database, 'pakflow_db');
  } finally {
    process.env = prevEnv;
  }
});

test('Full end-to-end MySQL store flow (admin, cookies, credits atomic dedupe, portal)', async () => {
  const pool = createSqliteBackedMysqlPool();
  const { server, db } = createApp({
    dbDriver: 'mysql',
    mysql: { host: 'mock', user: 'mock', password: '', database: 'mock' },
    mysqlPool: pool,
    port: 0,
    host: '127.0.0.1',
    adminEmail: 'pakflow@gmail.com',
    adminPassword: 'admin@123'
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.driver, 'mysql');

    const adminLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'pakflow@gmail.com', password: 'admin@123' })
    });
    const adminLogin = await adminLoginRes.json();
    assert.equal(adminLoginRes.status, 200);
    assert.equal(adminLogin.success, true);
    const adminHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${adminLogin.token}`
    };

    // Cookie slot creation
    const exp = Math.floor(Date.now() / 1000) + 86400 * 30;
    const slotRes = await fetch(`${baseUrl}/api/admin/cookies`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'MySQL Flow Session',
        cookiesJson: JSON.stringify([
          { name: 'SID', value: 'abc', domain: '.google.com', path: '/', expirationDate: exp },
          { name: '__Host-next-auth.session-token', value: 'def', domain: 'labs.google', path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: exp }
        ])
      })
    });
    const slotData = await slotRes.json();
    assert.equal(slotRes.status, 201);
    assert.equal(slotData.session.cookie_count, 2);

    // User creation
    const userRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'PakTools',
        email: 'paktools123@gmail.com',
        password: 'MemberPass99!',
        creditPlan: 'credits_45000',
        maxDevices: 1
      })
    });
    const userData = await userRes.json();
    assert.equal(userRes.status, 201);
    assert.equal(userData.user.balance, 45000);

    // User login & concurrent atomic deduction check (12 credits once)
    const loginRes = await fetch(`${baseUrl}/api/user/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'paktools123@gmail.com', password: 'MemberPass99!', deviceId: 'dev_mysql_1' })
    });
    const loginData = await loginRes.json();
    assert.equal(loginRes.status, 200);
    const memberHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${loginData.token}`
    };

    const chargeId = `flow:${sha256('mysql-video-op-1')}`;
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/extension/charge.php`, {
        method: 'POST', headers: memberHeaders,
        body: JSON.stringify({ chargeId, model: 'omni_flash', outcome: 'completed' })
      }),
      fetch(`${baseUrl}/api/extension/charge.php`, {
        method: 'POST', headers: memberHeaders,
        body: JSON.stringify({ chargeId, model: 'omni_flash', outcome: 'completed' })
      })
    ]);
    const [j1, j2] = await Promise.all([r1.json(), r2.json()]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(j1.balance, 44988);
    assert.equal(j2.balance, 44988);

    // Overview & settings work cleanly on MySQL
    const ov = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: adminHeaders })).json();
    assert.equal(ov.success, true);
    assert.equal(ov.stats.totalVideos, 1);
    assert.equal(ov.stats.totalCreditsSpent, 12);

    // Reset devices + credit adjust
    const adjRes = await fetch(`${baseUrl}/api/admin/users/${userData.user.id}/adjust-credits`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ mode: 'delta', delta: 12, note: 'Refund check' })
    });
    const adj = await adjRes.json();
    assert.equal(adjRes.status, 200);
    assert.equal(adj.user.balance, 45000);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
