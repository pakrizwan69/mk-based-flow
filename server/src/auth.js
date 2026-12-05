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
  // Keep daysLeft numeric even for lifetime plans so popup.js doesn't show an infinite loading skeleton.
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

function createSession(db, { userId, kind, deviceId = '', userAgent = '', ip = '', ttlDays = 30 }) {
  const prefix = kind === 'admin' ? 'mka_' : (kind === 'web' ? 'mkw_' : 'mkt_');
  const token = generateToken(prefix);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO sessions (token, user_id, kind, device_id, user_agent, ip, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(token, userId, kind, String(deviceId || ''), String(userAgent || '').slice(0, 300), String(ip || ''), expiresAt);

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

function getSessionUser(db, token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT
      s.token AS session_token,
      s.kind AS session_kind,
      s.device_id AS session_device_id,
      s.expires_at AS session_expires_at,
      u.*
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row) return null;
  if (Date.parse(row.session_expires_at) <= Date.now()) {
    db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
    return null;
  }
  db.prepare(`UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE token = ?`).run(token);
  return row;
}

function authenticateMember(db, req) {
  const token = extractExtensionToken(req);
  if (!token) throw new HttpError(401, 'Authentication required. Please sign in.');
  const user = getSessionUser(db, token);
  assertUserEligible(user);
  return user;
}

function authenticateAdmin(db, req) {
  const token = extractAdminToken(req);
  if (!token) throw new HttpError(401, 'Admin authentication required.');
  const user = getSessionUser(db, token);
  if (!user || user.role !== 'admin' || user.session_kind !== 'admin') {
    throw new HttpError(401, 'Invalid or expired admin session.');
  }
  if (user.status !== 'active') {
    throw new HttpError(403, 'Admin account is disabled.');
  }
  return user;
}

function registerUserDevice(db, user, deviceId, ip = '') {
  const cleanId = String(deviceId || '').trim();
  if (!cleanId) return;

  const existing = db.prepare(`SELECT id FROM user_devices WHERE user_id = ? AND device_id = ?`).get(user.id, cleanId);
  if (existing) {
    db.prepare(`
      UPDATE user_devices SET last_ip = ?, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
    `).run(ip, existing.id);
    return;
  }

  const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`).get(user.id);
  const maxDevices = Math.max(1, Number(user.max_devices || 1));
  if (countRow.cnt >= maxDevices) {
    throw new HttpError(
      403,
      `Device limit reached (${maxDevices} device${maxDevices === 1 ? '' : 's'} allowed). Ask your admin to reset devices.`
    );
  }

  db.prepare(`
    INSERT INTO user_devices (user_id, device_id, last_ip) VALUES (?, ?, ?)
  `).run(user.id, cleanId, ip);
}

function getAvailableSlotsForUser(db, user) {
  let rows;
  if (user.assigned_slot_id) {
    rows = db.prepare(`
      SELECT id, name, version, cookie_count, status, earliest_expiry
      FROM cookie_sessions
      WHERE id = ? AND status = 'active'
    `).all(user.assigned_slot_id);
  } else {
    rows = db.prepare(`
      SELECT id, name, version, cookie_count, status, earliest_expiry
      FROM cookie_sessions
      WHERE status = 'active'
      ORDER BY id ASC
    `).all();
  }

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
