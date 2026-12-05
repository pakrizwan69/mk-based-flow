'use strict';

const { getConfig } = require('./config');
const { initDatabase } = require('./db');
const { hashPassword } = require('./security');

const [, , emailArg, passwordArg] = process.argv;
const config = getConfig();
const db = initDatabase(config);

const email = (emailArg || config.adminBootstrapEmail).trim().toLowerCase();
const password = passwordArg || config.adminBootstrapPassword;

const existing = db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
const hash = hashPassword(password);

if (existing) {
  db.prepare(`
    UPDATE users
    SET password_hash = ?, role = 'admin', status = 'active', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ?
  `).run(hash, existing.id);
  console.log(`Updated admin password for ${email}`);
} else {
  db.prepare(`
    INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, notes)
    VALUES ('MK Administrator', ?, ?, 'admin', 'active', 'unlimited', NULL, NULL, NULL, 10, 'Reset CLI admin')
  `).run(email, hash);
  console.log(`Created admin account ${email}`);
}

db.close();
