'use strict';

const http = require('node:http');
const path = require('node:path');
const { getConfig } = require('./config');
const { initDatabase } = require('./db');
const { HttpError, applyCors, sendJson, sendHtml, serveStaticFile } = require('./http');
const { handleExtensionApi } = require('./routes/extensionApi');
const { handleAdminApi } = require('./routes/adminApi');
const { handlePortalRoutes } = require('./routes/portalRoutes');

function createApp(configOverrides = {}) {
  const config = getConfig(configOverrides);
  const db = initDatabase(config);
  const adminPublicDir = path.join(config.serverRoot, 'public', 'admin');

  const server = http.createServer(async (req, res) => {
    try {
      applyCors(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        try {
          if (typeof db.ready === 'function') await db.ready();
          sendJson(res, 200, { ok: true, service: 'pakflow-server', driver: db.driver, timestamp: new Date().toISOString() });
        } catch (dbErr) {
          sendJson(res, 503, { ok: false, service: 'pakflow-server', driver: db.driver, error: dbErr.message, timestamp: new Date().toISOString() });
        }
        return;
      }

      if (typeof db.ready === 'function') {
        await db.ready();
      }

      if (await handleExtensionApi({ req, res, pathname, url, db, config })) return;
      if (await handleAdminApi({ req, res, pathname, url, db, config })) return;
      if (await handlePortalRoutes({ req, res, pathname, url, db, config })) return;

      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(302, { Location: '/admin/' });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/admin') {
        res.writeHead(302, { Location: '/admin/' });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/admin/')) {
        const rel = pathname.slice('/admin/'.length) || 'index.html';
        if (serveStaticFile(res, rel, adminPublicDir)) return;
        if (serveStaticFile(res, 'index.html', adminPublicDir)) return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { success: false, error: `Unknown endpoint: ${pathname}` });
        return;
      }

      sendHtml(res, 404, '<h1>404 - Not Found</h1><p><a href="/admin/">Go to Admin Console</a> | <a href="/portal/dashboard.php">Member Portal</a></p>');
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { success: false, error: err.message });
        return;
      }
      console.error('[server] Unhandled error:', err);
      sendJson(res, 500, { success: false, error: 'Internal server error.' });
    }
  });

  return { server, db, config };
}

function startServer(configOverrides = {}) {
  const { server, db, config } = createApp(configOverrides);

  server.on('error', err => {
    console.error(`[server] Failed to bind ${config.socketPath || config.port}:`, err.message);
    try { db.close(); } catch { /* noop */ }
    process.exit(1);
  });

  const onListen = () => {
    const addr = server.address();
    const boundDesc = typeof addr === 'string'
      ? addr
      : `http://${(!config.host || config.host === '0.0.0.0' || config.host === '::') ? 'localhost' : config.host}:${addr?.port || config.port}`;
    console.log('');
    console.log('==========================================================');
    console.log('  Pakflow Management Server is running!');
    console.log('==========================================================');
    console.log(`  Listening     : ${boundDesc}`);
    console.log(`  Admin Panel   : ${typeof addr === 'string' ? config.publicUrl : boundDesc}/admin/`);
    console.log(`  Member Portal : ${typeof addr === 'string' ? config.publicUrl : boundDesc}/portal/dashboard.php`);
    console.log(`  Public Domain : ${config.publicUrl}`);
    console.log(`  Store Driver  : ${db.driver}`);
    console.log(`  Bootstrap Admin Email : ${config.adminBootstrapEmail}`);
    console.log('==========================================================');
    console.log('');
  };

  if (config.socketPath) server.listen(config.socketPath, onListen);
  else if (config.host) server.listen(config.port, config.host, onListen);
  else server.listen(config.port, onListen);

  const shutdown = () => {
    server.close(async () => {
      try { await db.close(); } catch { /* noop */ }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, db, config };
}

module.exports = { createApp, startServer };
