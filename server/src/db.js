'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword, DEFAULT_TARIFFS } = require('./security');
const { createSqliteStore } = require('./store/sqliteStore');
const { createJsonStore } = require('./store/jsonStore');
const { createMysqlStore } = require('./store/mysqlStore');

function tryLoadNodeSqlite() {
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod.DatabaseSync;
    }
  } catch {
    // node:sqlite is unavailable on Node < 22.13 (or without --experimental-sqlite)
  }
  return null;
}

function tryLoadMysql2Promise() {
  try {
    return require('mysql2/promise');
  } catch {
    return null;
  }
}

function resolveWritableDataDir(preferredDir) {
  const candidates = [
    preferredDir,
    process.env.HOME ? path.join(process.env.HOME, 'pakflow-data') : null,
    path.join(os.tmpdir(), 'pakflow-data')
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.write-probe-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return dir;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function buildDefaults(config) {
  return {
    defaultSettings: {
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
        title: 'Follow Pakflow on WhatsApp',
        link: 'https://whatsapp.com/channel/0029Vb8vZzRCXC3PTRV59E1p'
      },
      portal: {
        brandName: 'Pakflow',
        supportUrl: ''
      }
    },
    admin: {
      name: config.adminBootstrapName,
      email: config.adminBootstrapEmail,
      passwordHash: hashPassword(config.adminBootstrapPassword)
    }
  };
}

function initDatabase(config) {
  const defaults = buildDefaults(config);
  const isMemory = config.dbPath === ':memory:';
  const wantMysql = config.dbDriver === 'mysql' ||
    (config.dbDriver === 'auto' && !isMemory && config.mysql?.configured);

  if (wantMysql) {
    if (!config.mysql?.configured && !config.mysqlPool) {
      throw new Error('MySQL driver selected, but MYSQL_HOST / MYSQL_USER / MYSQL_DATABASE (or MYSQL_URL) are not configured.');
    }
    const mysqlPromise = config.mysqlPool ? null : tryLoadMysql2Promise();
    if (!mysqlPromise && !config.mysqlPool) {
      throw new Error('mysql2 package is not installed. Run "npm install" inside server/.');
    }
    console.log(`[db] Using MySQL store (${config.mysql?.host || 'pool'}/${config.mysql?.database || 'db'})`);
    return createMysqlStore({
      mysqlPromise,
      mysqlConfig: config.mysql || {},
      pool: config.mysqlPool || null,
      defaults
    });
  }

  const writableDir = isMemory ? null : resolveWritableDataDir(config.dataDir);
  if (!isMemory && writableDir && writableDir !== config.dataDir) {
    console.warn(`[db] Data dir ${config.dataDir} is not writable; using ${writableDir}`);
  }

  let effectiveDbPath = config.dbPath;
  let effectiveJsonPath = config.jsonDbPath;
  if (!isMemory) {
    if (!writableDir) {
      console.warn('[db] No writable directory found; falling back to in-memory store.');
      effectiveDbPath = ':memory:';
      effectiveJsonPath = ':memory:';
    } else if (writableDir !== config.dataDir) {
      effectiveDbPath = path.join(writableDir, path.basename(config.dbPath));
      effectiveJsonPath = path.join(writableDir, path.basename(config.jsonDbPath));
    }
  }

  let store = null;
  const DatabaseSync = config.dbDriver === 'json' ? null : tryLoadNodeSqlite();

  if (DatabaseSync) {
    try {
      store = createSqliteStore({ DatabaseSync, dbPath: effectiveDbPath });
    } catch (err) {
      console.warn(`[db] SQLite init failed (${err.message}); falling back to JSON store.`);
      store = null;
    }
  }

  if (!store) {
    const jsonPath = effectiveDbPath === ':memory:'
      ? ':memory:'
      : (effectiveJsonPath || path.join(writableDir || config.dataDir, 'flowbymk.json'));
    if (config.dbDriver !== 'json' && !DatabaseSync) {
      console.log(`[db] node:sqlite unavailable on Node ${process.version}; using JSON store at ${jsonPath}`);
    }
    store = createJsonStore({ jsonPath });
  }

  store.seedDefaults(defaults);

  // Migrate legacy tiered defaults (12 / 4 / 10 / 100) to uniform 12 credits per video.
  const existingTariffs = store.getSetting('tariffs', null);
  const mc = existingTariffs && existingTariffs.modelCosts;
  if (mc && mc.omni_flash === 12 && mc.veo_lite === 4 && mc.veo_fast === 10 && mc.veo_quality === 100) {
    store.setSetting('tariffs', {
      modelCosts: { omni_flash: 12, veo_lite: 12, veo_fast: 12, veo_quality: 12 },
      downloadCosts: existingTariffs.downloadCosts || DEFAULT_TARIFFS.downloadCosts
    });
  }

  return store;
}

function getSetting(store, key, fallback = null) {
  return store.getSetting(key, fallback);
}

function setSetting(store, key, value) {
  return store.setSetting(key, value);
}

module.exports = {
  initDatabase,
  getSetting,
  setSetting
};
