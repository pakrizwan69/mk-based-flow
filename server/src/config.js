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

function getConfig(overrides = {}) {
  const fileCfg = loadFileConfig();
  const portRaw = overrides.port ?? process.env.PORT ?? fileCfg.port ?? 4000;
  const { port, socketPath } = resolveListenTarget(portRaw);

  const defaultHost = (process.env.PORT || process.platform !== 'win32') ? '0.0.0.0' : '';

  return {
    serverRoot: SERVER_ROOT,
    dataDir: overrides.dataDir || process.env.FLOW_DATA_DIR || fileCfg.dataDir || DATA_DIR,
    dbPath: overrides.dbPath || process.env.FLOW_DB_PATH || fileCfg.dbPath || path.join(DATA_DIR, 'flowbymk.sqlite'),
    jsonDbPath: overrides.jsonDbPath || process.env.FLOW_JSON_DB_PATH || fileCfg.jsonDbPath || path.join(DATA_DIR, 'flowbymk.json'),
    dbDriver: overrides.dbDriver || process.env.FLOW_DB_DRIVER || fileCfg.dbDriver || 'auto',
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
