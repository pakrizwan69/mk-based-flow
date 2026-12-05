'use strict';

const { getConfig } = require('./config');
const { initDatabase } = require('./db');
const { hashPassword } = require('./security');

async function main() {
  const [, , emailArg, passwordArg] = process.argv;
  const config = getConfig();
  const store = initDatabase(config);
  if (typeof store.ready === 'function') {
    await store.ready();
  }

  const email = (emailArg || config.adminBootstrapEmail).trim().toLowerCase();
  const password = passwordArg || config.adminBootstrapPassword;

  const result = await store.resetAdminCredentials({
    email,
    passwordHash: hashPassword(password),
    name: config.adminBootstrapName || 'Pakflow Admin'
  });

  console.log(`${result.created ? 'Created' : 'Updated'} admin account for ${result.email}`);
  await store.close();
}

main().catch(err => {
  console.error('[reset-admin] Failed:', err.message);
  process.exit(1);
});
