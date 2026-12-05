'use strict';

const path = require('node:path');
const { hashPassword, DEFAULT_TARIFFS } = require('./security');
const { createSqliteStore } = require('./store/sqliteStore');
const { createJsonStore } = require('./store/jsonStore');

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

function initDatabase(config) {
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
      title: 'Follow Pakflow on WhatsApp',
      link: 'https://whatsapp.com/channel/0029Vb8vZzRCXC3PTRV59E1p'
    },
    portal: {
      brandName: 'Pakflow',
      supportUrl: ''
    }
  };

  let store;
  const DatabaseSync = config.dbDriver === 'json' ? null : tryLoadNodeSqlite();

  if (DatabaseSync) {
    store = createSqliteStore({ DatabaseSync, dbPath: config.dbPath });
  } else {
    const jsonPath = config.dbPath === ':memory:'
      ? ':memory:'
      : (config.jsonDbPath || path.join(config.dataDir, 'flowbymk.json'));
    if (config.dbDriver !== 'json') {
      console.log(`[db] node:sqlite unavailable on Node ${process.version}; using JSON store at ${jsonPath}`);
    }
    store = createJsonStore({ jsonPath });
  }

  store.seedDefaults({
    defaultSettings,
    admin: {
      name: config.adminBootstrapName,
      email: config.adminBootstrapEmail,
      passwordHash: hashPassword(config.adminBootstrapPassword)
    }
  });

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
