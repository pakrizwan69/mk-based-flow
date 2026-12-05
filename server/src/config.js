'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SERVER_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(SERVER_ROOT, 'data');
const CONFIG_FILE = path.join(SERVER_ROOT, 'config.json');

function loadFileConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.warn('[config] Failed to read config.json:', err.message);
  }
  return {};
}

function resolveListenTarget(raw) {
  if (raw === 0 || raw === '0') return { port: 0, socketPath: null };
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const str = String(raw).trim();
    const num = Number(str);
    if (Number.isInteger(num) && num >= 0 && num <= 65535) {
      return { port: num, socketPath: null };
    }
    // Hostinger / LiteSpeed lsnode / Passenger can pass a Unix socket or Windows pipe in PORT
    return { port: null, socketPath: str };
  }
  return { port: 4000, socketPath: null };
}

function parseBoolEnv(val) {
  if (typeof val === 'boolean') return val;
  if (val === undefined || val === null || val === '') return false;
  return ['1', 'true', 'yes', 'required', 'on'].includes(String(val).trim().toLowerCase());
}

function parseMysqlConfig(overrides = {}, fileCfg = {}) {
  const fileMysql = fileCfg.mysql && typeof fileCfg.mysql === 'object' ? fileCfg.mysql : {};
  const overrideMysql = overrides.mysql && typeof overrides.mysql === 'object' ? overrides.mysql : {};

  const urlStr = String(
    overrideMysql.url ?? overrides.mysqlUrl ??
    process.env.MYSQL_URL ?? process.env.DATABASE_URL ?? process.env.FLOW_MYSQL_URL ??
    fileMysql.url ?? fileCfg.mysqlUrl ?? ''
  ).trim();

  let fromUrl = {};
  if (urlStr) {
    try {
      const parsed = new URL(urlStr);
      if (/^mysql2?:$/i.test(parsed.protocol)) {
        fromUrl = {
          host: parsed.hostname || '',
          port: parsed.port ? Number(parsed.port) : 3306,
          user: decodeURIComponent(parsed.username || ''),
          password: decodeURIComponent(parsed.password || ''),
          database: parsed.pathname.replace(/^\/+/, ''),
          ssl: parseBoolEnv(parsed.searchParams.get('ssl')) ||
            ['REQUIRED', 'VERIFY_CA', 'VERIFY_IDENTITY'].includes(String(parsed.searchParams.get('ssl-mode') || '').toUpperCase())
        };
      }
    } catch (err) {
      console.warn('[config] Invalid MYSQL_URL ignored:', err.message);
    }
  }

  const host = String(
    overrideMysql.host ?? overrides.mysqlHost ??
    process.env.MYSQL_HOST ?? process.env.DB_HOST ?? process.env.FLOW_MYSQL_HOST ??
    fileMysql.host ?? fileCfg.mysqlHost ?? fromUrl.host ?? ''
  ).trim();

  const portRaw =
    overrideMysql.port ?? overrides.mysqlPort ??
    process.env.MYSQL_PORT ?? process.env.DB_PORT ?? process.env.FLOW_MYSQL_PORT ??
    fileMysql.port ?? fileCfg.mysqlPort ?? fromUrl.port ?? 3306;
  const port = Number(portRaw) || 3306;

  const user = String(
    overrideMysql.user ?? overrides.mysqlUser ??
    process.env.MYSQL_USER ?? process.env.MYSQL_USERNAME ?? process.env.DB_USER ?? process.env.DB_USERNAME ?? process.env.FLOW_MYSQL_USER ??
    fileMysql.user ?? fileCfg.mysqlUser ?? fromUrl.user ?? ''
  ).trim();

  const password = String(
    overrideMysql.password ?? overrides.mysqlPassword ??
    process.env.MYSQL_PASSWORD ?? process.env.MYSQL_PASS ?? process.env.DB_PASSWORD ?? process.env.DB_PASS ?? process.env.FLOW_MYSQL_PASSWORD ??
    fileMysql.password ?? fileCfg.mysqlPassword ?? fromUrl.password ?? ''
  );

  const database = String(
    overrideMysql.database ?? overrides.mysqlDatabase ??
    process.env.MYSQL_DATABASE ?? process.env.MYSQL_DB ?? process.env.DB_NAME ?? process.env.DB_DATABASE ?? process.env.FLOW_MYSQL_DATABASE ??
    fileMysql.database ?? fileCfg.mysqlDatabase ?? fromUrl.database ?? ''
  ).trim();

  const ssl = parseBoolEnv(
    overrideMysql.ssl ?? overrides.mysqlSsl ??
    process.env.MYSQL_SSL ?? process.env.DB_SSL ?? process.env.FLOW_MYSQL_SSL ??
    fileMysql.ssl ?? fileCfg.mysqlSsl ?? fromUrl.ssl
  );

  const configured = Boolean(host && user && database);
  return {
    configured,
    url: urlStr,
    host,
    port,
    user,
    password,
    database,
    ssl
  };
}

function getConfig(overrides = {}) {
  const fileCfg = loadFileConfig();
  const portRaw = overrides.port ?? process.env.PORT ?? fileCfg.port ?? 4000;
  const { port, socketPath } = resolveListenTarget(portRaw);

  const defaultHost = (process.env.PORT || process.platform !== 'win32') ? '0.0.0.0' : '';
  const mysql = parseMysqlConfig(overrides, fileCfg);
  const rawDriver = String(overrides.dbDriver || process.env.FLOW_DB_DRIVER || process.env.DB_DRIVER || fileCfg.dbDriver || 'auto').trim().toLowerCase();

  return {
    serverRoot: SERVER_ROOT,
    dataDir: overrides.dataDir || process.env.FLOW_DATA_DIR || fileCfg.dataDir || DATA_DIR,
    dbPath: overrides.dbPath || process.env.FLOW_DB_PATH || fileCfg.dbPath || path.join(DATA_DIR, 'flowbymk.sqlite'),
    jsonDbPath: overrides.jsonDbPath || process.env.FLOW_JSON_DB_PATH || fileCfg.jsonDbPath || path.join(DATA_DIR, 'flowbymk.json'),
    dbDriver: rawDriver,
    mysql,
    mysqlPool: overrides.mysqlPool || null,
    host: overrides.host ?? process.env.HOST ?? fileCfg.host ?? defaultHost,
    port: port ?? 4000,
    socketPath,
    publicUrl: String(overrides.publicUrl || process.env.PUBLIC_URL || fileCfg.publicUrl || 'https://flowbyrizi.site').replace(/\/+$/, ''),
    tokenTtlDays: Number(overrides.tokenTtlDays || process.env.TOKEN_TTL_DAYS || fileCfg.tokenTtlDays || 30),
    adminBootstrapEmail: String(overrides.adminEmail || process.env.ADMIN_EMAIL || fileCfg.adminEmail || 'pakflow@gmail.com').trim().toLowerCase(),
    adminBootstrapPassword: String(overrides.adminPassword || process.env.ADMIN_PASSWORD || fileCfg.adminPassword || 'admin@123'),
    adminBootstrapName: String(overrides.adminName || process.env.ADMIN_NAME || fileCfg.adminName || 'Pakflow Admin')
  };
}

module.exports = { getConfig, SERVER_ROOT };
