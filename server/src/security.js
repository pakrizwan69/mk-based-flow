'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./http');

const ALLOWED_COOKIE_ROOTS = ['labs.google', 'google.com', 'googleapis.com'];
const SAME_SITE_VALUES = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);

const PLAN_DEFAULTS = Object.freeze({
  credits_25000: { id: 'credits_25000', label: '25K Plan', credits: 25000, unlimited: false },
  credits_45000: { id: 'credits_45000', label: '45K Plan', credits: 45000, unlimited: false },
  unlimited: { id: 'unlimited', label: 'Unlimited', credits: null, unlimited: true }
});

const DEFAULT_TARIFFS = Object.freeze({
  modelCosts: {
    omni_flash: 12,
    veo_lite: 12,
    veo_fast: 12,
    veo_quality: 12
  },
  downloadCosts: {
    video4k: 50
  }
});

function hashPassword(password) {
  const plain = String(password || '');
  if (plain.length < 6) {
    throw new HttpError(400, 'Password must be at least 6 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  const plain = String(password || '');
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(plain, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function generateToken(prefix = 'mk_') {
  return prefix + crypto.randomBytes(32).toString('hex');
}

function isAllowedCookieDomain(rawDomain) {
  const clean = String(rawDomain || '').trim().toLowerCase().replace(/^\.+/, '');
  if (!clean || clean.includes(':') || clean.includes('/') || /\s/.test(clean)) return null;
  const ok = ALLOWED_COOKIE_ROOTS.some(root => clean === root || clean.endsWith('.' + root));
  return ok ? clean : null;
}

function normalizeSameSite(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const normalized = String(value).toLowerCase().replaceAll('-', '_');
  const mapped = normalized === 'none' ? 'no_restriction' : normalized;
  if (!SAME_SITE_VALUES.has(mapped)) return undefined;
  return mapped;
}

/**
 * Validates and normalizes cookie exports before saving to the database so
 * extension CookieCore.prepareImport & applyDeclarativeSession always accept them.
 */
function validateCookieExport(input) {
  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw new HttpError(400, 'Cookie JSON cannot be empty.');
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new HttpError(400, `Invalid JSON: ${err.message}`);
    }
  }

  const rawList = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.cookies) ? parsed.cookies : null);
  if (!rawList) {
    throw new HttpError(400, 'Expected a JSON array of cookies or an object with a "cookies" array.');
  }
  if (rawList.length === 0) {
    throw new HttpError(400, 'Cookie list is empty.');
  }
  if (rawList.length > 500) {
    throw new HttpError(400, 'Too many cookies (max 500 per session).');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const valid = [];
  let hasFlowScope = false;
  let skippedNonGoogle = 0;
  let earliestExpiry = null;

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = String(item.name || '').trim();
    if (!name) continue;
    const cleanDomain = isAllowedCookieDomain(item.domain);
    if (!cleanDomain) {
      skippedNonGoogle++;
      continue;
    }

    const expiration = Number(item.expirationDate);
    if (item.session !== true && Number.isFinite(expiration) && expiration > 0) {
      if (earliestExpiry === null || expiration < earliestExpiry) {
        earliestExpiry = Math.floor(expiration);
      }
    }

    if (cleanDomain === 'google.com' || cleanDomain.endsWith('.google.com') ||
        cleanDomain === 'labs.google' || cleanDomain.endsWith('.labs.google')) {
      hasFlowScope = true;
    }

    const cleaned = {
      name,
      value: item.value !== undefined && item.value !== null ? String(item.value) : '',
      domain: String(item.domain).trim(),
      path: typeof item.path === 'string' && item.path.startsWith('/') ? item.path : '/',
      secure: Boolean(item.secure),
      httpOnly: Boolean(item.httpOnly),
      hostOnly: typeof item.hostOnly === 'boolean' ? item.hostOnly : !String(item.domain).trim().startsWith('.'),
      session: Boolean(item.session)
    };
    const sameSite = normalizeSameSite(item.sameSite);
    if (sameSite) cleaned.sameSite = sameSite;
    if (!cleaned.session && Number.isFinite(expiration) && expiration > 0) {
      cleaned.expirationDate = expiration;
    }
    if (item.partitionKey && typeof item.partitionKey === 'object' && !Array.isArray(item.partitionKey)) {
      cleaned.partitionKey = item.partitionKey;
    }
    valid.push(cleaned);
  }

  if (!valid.length || !hasFlowScope) {
    throw new HttpError(400, 'No valid Google Flow cookies (google.com / labs.google) were found in this export.');
  }

  const allExpired = valid.every(c => !c.session && Number.isFinite(c.expirationDate) && c.expirationDate <= nowSeconds);
  return {
    cookies: valid,
    cookieCount: valid.length,
    skippedNonGoogle,
    earliestExpiry,
    allExpired
  };
}

function computeDaysLeft(expiresAt) {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  const diff = ms - Date.now();
  if (diff <= 0) return 0;
  return Math.ceil(diff / (24 * 60 * 60 * 1000));
}

function isUserExpired(user) {
  if (!user || !user.expires_at) return false;
  const ms = Date.parse(user.expires_at);
  return Number.isFinite(ms) && ms <= Date.now();
}

function parseCookiesHeader(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function normalizeTariffs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mc = src.modelCosts && typeof src.modelCosts === 'object' ? src.modelCosts : {};
  const dc = src.downloadCosts && typeof src.downloadCosts === 'object' ? src.downloadCosts : {};
  const modelCosts = {};
  for (const [k, defVal] of Object.entries(DEFAULT_TARIFFS.modelCosts)) {
    const n = Number(mc[k]);
    modelCosts[k] = Number.isInteger(n) && n >= 0 ? n : defVal;
  }
  const v4k = Number(dc.video4k);
  return {
    modelCosts,
    downloadCosts: {
      video4k: Number.isInteger(v4k) && v4k >= 0 ? v4k : DEFAULT_TARIFFS.downloadCosts.video4k
    }
  };
}

module.exports = {
  PLAN_DEFAULTS,
  DEFAULT_TARIFFS,
  hashPassword,
  verifyPassword,
  generateToken,
  validateCookieExport,
  computeDaysLeft,
  isUserExpired,
  parseCookiesHeader,
  escapeHtml,
  normalizeTariffs
};
