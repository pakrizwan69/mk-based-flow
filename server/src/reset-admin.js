'use strict';

const { getConfig } = require('./config');
const { initDatabase } = require('./db');
const { hashPassword } = require('./security');

const [, , emailArg, passwordArg] = process.argv;
const config = getConfig();
const store = initDatabase(config);

const email = (emailArg || config.adminBootstrapEmail).trim().toLowerCase();
const password = passwordArg || config.adminBootstrapPassword;

const result = store.resetAdminCredentials({
  email,
  passwordHash: hashPassword(password),
  name: config.adminBootstrapName || 'Pakflow Admin'
});

console.log(`${result.created ? 'Created' : 'Updated'} admin account for ${result.email}`);
store.close();
