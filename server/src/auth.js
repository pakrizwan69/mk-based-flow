'use strict';

const { HttpError } = require('./http');
const {
  PLAN_DEFAULTS,
  generateToken,
  computeDaysLeft,
  isUserExpired,
  parseCookiesHeader
} = require('./security');

function extractExtensionToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const val = auth.slice(7).trim();
    if (val) return val;
  }
  const xSid = req.headers['x-session-id'];
  if (typeof xSid === 'string' && xSid.trim()) {
    return xSid.trim();
  }
  const cookies = parseCookiesHeader(req.headers.cookie);
  if (cookies.PHPSESSID) return cookies.PHPSESSID;
  return '';
}

function extractAdminToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const val = auth.slice(7).trim();
    if (val) return val;
  }
  const cookies = parseCookiesHeader(req.headers.cookie);
  if (cookies.mk_admin_token) return cookies.mk_admin_token;
  return '';
}

function buildUserDto(user) {
  const plan = PLAN_DEFAULTS[user.credit_plan] ? user.credit_plan : 'credits_45000';
  const planInfo = PLAN_DEFAULTS[plan];
  const unlimited = plan === 'unlimited';
  const balance = unlimited ? null : Number(user.credit_balance ?? planInfo.credits ?? 0);
  const planCredits = unlimited ? null : Number(user.plan_credits ?? planInfo.credits ?? 45000);
  const daysLeft = user.expires_at ? computeDaysLeft(user.expires_at) : 9999;

  return {
    id: user.id,
    name: user.name || user.email.split('@')[0],
    email: user.email,
    role: user.role,
    status: user.status,
    creditPlan: plan,
    plan,
    creditBalance: unlimited ? 'Unlimited' : balance,
    balance,
    planCredits,
    unlimited,
    daysLeft,
    expiresAt: user.expires_at || null,
    maxDevices: user.max_devices,
    activeSlotId: user.active_slot_id,
    assignedSlotId: user.assigned_slot_id
  };
}

async function createSession(store, { userId, kind, deviceId = '', userAgent = '', ip = '', ttlDays = 30 }) {
  const prefix = kind === 'admin' ? 'mka_' : (kind === 'web' ? 'mkw_' : 'mkt_');
  const token = generateToken(prefix);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();

  await store.createSession({
    token,
    userId,
    kind,
    deviceId: String(deviceId || ''),
    userAgent: String(userAgent || '').slice(0, 300),
    ip: String(ip || ''),
    expiresAt
  });

  return { token, expiresAt };
}

function assertUserEligible(user) {
  if (!user) throw new HttpError(401, 'Session expired or invalid. Please sign in.');
  if (user.status !== 'active') {
    throw new HttpError(403, 'Your account has been suspended. Please contact administrator.');
  }
  if (isUserExpired(user)) {
    throw new HttpError(403, 'Your subscription has expired. Please renew your plan.');
  }
}

async function getSessionUser(store, token) {
  return store.getSessionUser(token);
}

async function authenticateMember(store, req) {
  const token = extractExtensionToken(req);
  if (!token) throw new HttpError(401, 'Authentication required. Please sign in.');
  const user = await getSessionUser(store, token);
  assertUserEligible(user);
  return user;
}

async function authenticateAdmin(store, req) {
  const token = extractAdminToken(req);
  if (!token) throw new HttpError(401, 'Admin authentication required.');
  const user = await getSessionUser(store, token);
  if (!user || user.role !== 'admin' || user.session_kind !== 'admin') {
    throw new HttpError(401, 'Invalid or expired admin session.');
  }
  if (user.status !== 'active') {
    throw new HttpError(403, 'Admin account is disabled.');
  }
  return user;
}

async function registerUserDevice(store, user, deviceId, ip = '') {
  return store.registerUserDevice(user, deviceId, ip);
}

async function getAvailableSlotsForUser(store, user) {
  const rows = await store.listActiveCookieSlots(user.assigned_slot_id || null);
  const slots = rows.map(r => ({
    key: String(r.id),
    id: r.id,
    name: r.name,
    version: r.version,
    cookieCount: r.cookie_count,
    cookie_count: r.cookie_count
  }));

  const preferred = user.active_slot_id ? String(user.active_slot_id) : '';
  const activeSlot = slots.some(s => s.key === preferred) ? preferred : (slots[0]?.key || '');

  return { slots, activeSlot };
}

module.exports = {
  extractExtensionToken,
  extractAdminToken,
  buildUserDto,
  createSession,
  assertUserEligible,
  getSessionUser,
  authenticateMember,
  authenticateAdmin,
  registerUserDevice,
  getAvailableSlotsForUser
};
