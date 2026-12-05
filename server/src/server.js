'use strict';

// Hostinger / lsnode requires the entry file directly without require.main === module,
// so startServer() must be called unconditionally when src/server.js is loaded.
process.on('uncaughtException', err => {
  console.error('[pakflow] Uncaught Exception:', err && err.stack ? err.stack : err);
  process.exit(1);
});

process.on('unhandledRejection', reason => {
  console.error('[pakflow] Unhandled Rejection:', reason);
});

const { startServer } = require('./app');

module.exports = startServer();
