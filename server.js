'use strict';

// Root entrypoint for Hostinger / cloud Node.js deployments.
process.on('uncaughtException', err => {
  console.error('[pakflow] Uncaught Exception:', err && err.stack ? err.stack : err);
  process.exit(1);
});

process.on('unhandledRejection', reason => {
  console.error('[pakflow] Unhandled Rejection:', reason);
});

const { createApp } = require('./server/src/server');

const { server, db, config } = createApp();

server.on('error', err => {
  console.error(`[pakflow] Failed to bind ${config.socketPath || config.port}:`, err.message);
  try { db.close(); } catch { /* noop */ }
  process.exit(1);
});

const onListen = () => {
  const addr = server.address();
  const target = typeof addr === 'string'
    ? addr
    : `http://${(!config.host || config.host === '0.0.0.0' || config.host === '::') ? 'localhost' : config.host}:${addr?.port || config.port}`;
  console.log(`Pakflow server listening on ${target} (driver=${db.driver}, publicUrl=${config.publicUrl})`);
};

if (config.socketPath) server.listen(config.socketPath, onListen);
else if (config.host) server.listen(config.port, config.host, onListen);
else server.listen(config.port, onListen);

const shutdown = () => {
  server.close(() => {
    try { db.close(); } catch { /* noop */ }
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
