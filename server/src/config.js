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

function getConfig(overrides = {}) {
  const fileCfg = loadFileConfig();
  const portRaw = overrides.port ?? process.env.PORT ?? fileCfg.port ?? 4000;
  const port = Number.isInteger(Number(portRaw)) && Number(portRaw) >= 0 ? Number(portRaw) : 4000;

  return {
    serverRoot: SERVER_ROOT,
    dataDir: overrides.dataDir || process.env.FLOW_DATA_DIR || fileCfg.dataDir || DATA_DIR,
    dbPath: overrides.dbPath || process.env.FLOW_DB_PATH || fileCfg.dbPath || path.join(DATA_DIR, 'flowbymk.sqlite'),
    host: overrides.host ?? process.env.HOST ?? fileCfg.host ?? '',
    port,
    publicUrl: String(overrides.publicUrl || process.env.PUBLIC_URL || fileCfg.publicUrl || 'https://flowbyrizi.site').replace(/\/+$/, ''),
    tokenTtlDays: Number(overrides.tokenTtlDays || process.env.TOKEN_TTL_DAYS || fileCfg.tokenTtlDays || 30),
    adminBootstrapEmail: String(overrides.adminEmail || process.env.ADMIN_EMAIL || fileCfg.adminEmail || 'admin@flowbymk.local').trim().toLowerCase(),
    adminBootstrapPassword: String(overrides.adminPassword || process.env.ADMIN_PASSWORD || fileCfg.adminPassword || 'Admin@12345'),
    adminBootstrapName: String(overrides.adminName || process.env.ADMIN_NAME || fileCfg.adminName || 'MK Administrator')
  };
}

module.exports = { getConfig, SERVER_ROOT };
