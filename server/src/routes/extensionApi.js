'use strict';

const { HttpError, sendJson, readJson, getClientIp } = require('../http');
const { getSetting } = require('../db');
const {
  verifyPassword,
  normalizeTariffs,
  DEFAULT_TARIFFS
} = require('../security');
const {
  authenticateMember,
  assertUserEligible,
  buildUserDto,
  createSession,
  registerUserDevice,
  getAvailableSlotsForUser
} = require('../auth');

const CHARGE_ID_PATTERN = /^(?:flow|download4k):[a-f0-9]{64}$/i;

function getTariffs(db) {
  return normalizeTariffs(getSetting(db, 'tariffs', DEFAULT_TARIFFS));
}

function getCreditsResponse(db, user) {
  const dto = buildUserDto(user);
  const tariffs = getTariffs(db);
  return {
    success: true,
    balance: dto.balance,
    unlimited: dto.unlimited,
    plan: dto.plan,
    planCredits: dto.planCredits,
    modelCosts: tariffs.modelCosts,
    downloadCosts: tariffs.downloadCosts
  };
}

function getSlotCookiesForUser(db, user, slotKey) {
  const slotId = Number(slotKey);
  if (!Number.isInteger(slotId) || slotId <= 0) {
    throw new HttpError(400, 'Invalid session slot ID.');
  }
  if (user.assigned_slot_id && Number(user.assigned_slot_id) !== slotId) {
    throw new HttpError(403, 'You do not have access to that session slot.');
  }

  const slot = db.prepare(`SELECT * FROM cookie_sessions WHERE id = ? AND status = 'active'`).get(slotId);
  if (!slot) {
    throw new HttpError(404, 'Cookie session not found or currently inactive.');
  }

  let cookies;
  try {
    cookies = JSON.parse(slot.cookies_json);
  } catch {
    throw new HttpError(500, 'Stored cookie payload is corrupted.');
  }

  return {
    success: true,
    id: slot.id,
    name: slot.name,
    version: slot.version,
    cookieCount: slot.cookie_count,
    cookies
  };
}

async function handleExtensionApi({ req, res, pathname, url, db, config }) {
  // Public endpoint: WhatsApp channel announcement
  if (req.method === 'GET' && pathname === '/api/channel') {
    const channel = getSetting(db, 'channel', { enabled: false, title: '', link: '' });
    sendJson(res, 200, { success: true, channel });
    return true;
  }

  // Extension direct email/password login
  if (req.method === 'POST' && pathname === '/api/user/login') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const deviceId = String(body.deviceId || '').trim();

    if (!email || !password) {
      throw new HttpError(400, 'Email and password are required.');
    }

    const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw new HttpError(401, 'Invalid email or password.');
    }

    assertUserEligible(user);
    const ip = getClientIp(req);
    registerUserDevice(db, user, deviceId, ip);

    const { token, expiresAt } = createSession(db, {
      userId: user.id,
      kind: 'extension',
      deviceId,
      userAgent: req.headers['user-agent'] || '',
      ip,
      ttlDays: config.tokenTtlDays
    });

    sendJson(res, 200, {
      success: true,
      token,
      expiresAt,
      user: buildUserDto(user)
    });
    return true;
  }

  // Primary extension session bootstrap (user + active slots)
  if (req.method === 'GET' && pathname === '/api/extension/session.php') {
    const user = authenticateMember(db, req);
    const { slots, activeSlot } = getAvailableSlotsForUser(db, user);
    sendJson(res, 200, {
      success: true,
      user: buildUserDto(user),
      activeSlot,
      slots
    });
    return true;
  }

  // Fallback profile endpoint used by background.js
  if (req.method === 'GET' && pathname === '/api/user/me') {
    const user = authenticateMember(db, req);
    sendJson(res, 200, {
      success: true,
      user: buildUserDto(user)
    });
    return true;
  }

  // Fallback cookie sessions listing
  if (req.method === 'GET' && (pathname === '/api/user/cookie-sessions' || pathname === '/api/cookies')) {
    const user = authenticateMember(db, req);
    const { slots, activeSlot } = getAvailableSlotsForUser(db, user);
    sendJson(res, 200, {
      success: true,
      activeSlot,
      sessions: slots
    });
    return true;
  }

  // Switch active slot preference
  if (req.method === 'POST' && pathname === '/api/extension/slot.php') {
    const user = authenticateMember(db, req);
    const body = await readJson(req);
    const slotId = Number(body.slot);
    if (!Number.isInteger(slotId) || slotId <= 0) {
      throw new HttpError(400, 'Invalid slot selection.');
    }
    if (user.assigned_slot_id && Number(user.assigned_slot_id) !== slotId) {
      throw new HttpError(403, 'You cannot switch away from your assigned slot.');
    }
    const exists = db.prepare(`SELECT id FROM cookie_sessions WHERE id = ? AND status = 'active'`).get(slotId);
    if (!exists) throw new HttpError(404, 'Selected session is not active.');

    db.prepare(`UPDATE users SET active_slot_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(slotId, user.id);
    sendJson(res, 200, { success: true, activeSlot: String(slotId) });
    return true;
  }

  // Cookie payload endpoints (both /api/cookies/:id and /api/extension/cookies.php?slot=...)
  if (req.method === 'GET' && pathname === '/api/extension/cookies.php') {
    const user = authenticateMember(db, req);
    const slotParam = url.searchParams.get('slot') || '';
    sendJson(res, 200, getSlotCookiesForUser(db, user, slotParam));
    return true;
  }

  const cookieByIdMatch = req.method === 'GET' && pathname.match(/^\/api\/cookies\/([^/]+)$/);
  if (cookieByIdMatch) {
    const user = authenticateMember(db, req);
    const slotParam = decodeURIComponent(cookieByIdMatch[1]);
    sendJson(res, 200, getSlotCookiesForUser(db, user, slotParam));
    return true;
  }

  // Credits endpoints
  if (req.method === 'GET' && (pathname === '/api/extension/credits.php' || pathname === '/api/user/credits' || pathname === '/api/credits')) {
    const user = authenticateMember(db, req);
    sendJson(res, 200, getCreditsResponse(db, user));
    return true;
  }

  // Atomic idempotent credit charge endpoint
  if (req.method === 'POST' && pathname === '/api/extension/charge.php') {
    const authedUser = authenticateMember(db, req);
    const body = await readJson(req);
    const chargeId = String(body.chargeId || '').trim();
    const isDownload4k = body.kind === 'download_4k';
    const model = isDownload4k ? 'download_4k' : String(body.model || '').trim();

    if (!CHARGE_ID_PATTERN.test(chargeId)) {
      throw new HttpError(400, 'Invalid or legacy charge ID rejected.');
    }
    if (isDownload4k && !chargeId.startsWith('download4k:')) {
      throw new HttpError(400, 'Mismatched 4K download charge ID.');
    }
    if (!isDownload4k && !chargeId.startsWith('flow:')) {
      throw new HttpError(400, 'Mismatched video generation charge ID.');
    }

    const tariffs = getTariffs(db);
    let cost;
    if (isDownload4k) {
      cost = tariffs.downloadCosts.video4k;
    } else if (Object.hasOwn(tariffs.modelCosts, model)) {
      cost = tariffs.modelCosts[model];
    } else {
      throw new HttpError(400, 'Unknown display model.');
    }

    let resultPayload;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare(`SELECT * FROM credit_ledger WHERE charge_id = ?`).get(chargeId);
      const freshUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(authedUser.id);
      assertUserEligible(freshUser);

      if (existing) {
        if (existing.user_id !== freshUser.id) {
          throw new HttpError(409, 'Charge ID conflict.');
        }
        db.exec('COMMIT');
        const dto = buildUserDto(freshUser);
        const deducted = Math.abs(Number(existing.amount || 0));
        resultPayload = {
          success: true,
          duplicate: true,
          balance: dto.balance,
          deducted,
          cost: deducted,
          unlimited: dto.unlimited,
          plan: dto.plan,
          planCredits: dto.planCredits,
          modelCosts: tariffs.modelCosts,
          downloadCosts: tariffs.downloadCosts
        };
      } else {
        const dto = buildUserDto(freshUser);
        if (dto.unlimited) {
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, ?, ?, ?, 0, NULL, ?)
          `).run(
            freshUser.id,
            chargeId,
            isDownload4k ? 'download_4k' : 'generation',
            model,
            isDownload4k ? '4K download (Unlimited)' : `Video generation (${model}, Unlimited)`
          );
          db.exec('COMMIT');
          resultPayload = {
            success: true,
            balance: null,
            deducted: 0,
            cost: 0,
            unlimited: true,
            plan: 'unlimited',
            planCredits: null,
            modelCosts: tariffs.modelCosts,
            downloadCosts: tariffs.downloadCosts
          };
        } else {
          const currentBalance = Number(freshUser.credit_balance ?? 0);
          if (currentBalance < cost) {
            throw new HttpError(402, 'Insufficient Pakflow credits. Please upgrade or top up your account.');
          }
          const newBalance = currentBalance - cost;
          db.prepare(`
            UPDATE users SET credit_balance = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
          `).run(newBalance, freshUser.id);

          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            freshUser.id,
            chargeId,
            isDownload4k ? 'download_4k' : 'generation',
            model,
            -cost,
            newBalance,
            isDownload4k ? '4K video download' : `Video generation (${model})`
          );
          db.exec('COMMIT');
          resultPayload = {
            success: true,
            balance: newBalance,
            deducted: cost,
            cost,
            unlimited: false,
            plan: dto.plan,
            planCredits: dto.planCredits,
            modelCosts: tariffs.modelCosts,
            downloadCosts: tariffs.downloadCosts
          };
        }
      }
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }

    sendJson(res, 200, resultPayload);
    return true;
  }

  // Proxy settings endpoint
  if (req.method === 'GET' && pathname === '/api/extension/proxy.php') {
    authenticateMember(db, req);
    const proxy = getSetting(db, 'proxy', { enabled: false });
    if (!proxy?.enabled || !proxy.host || !proxy.port) {
      sendJson(res, 200, { success: true, enabled: false, message: 'No single-IP proxy configured.' });
      return true;
    }
    sendJson(res, 200, {
      success: true,
      enabled: true,
      scheme: proxy.scheme || 'PROXY',
      host: proxy.host,
      port: Number(proxy.port),
      username: proxy.username || '',
      password: proxy.password || '',
      expires: Math.floor(Date.now() / 1000) + 3600
    });
    return true;
  }

  // Cookie expiry / sign-in redirect report from extension
  if (req.method === 'POST' && pathname === '/api/extension/report.php') {
    const user = authenticateMember(db, req);
    const body = await readJson(req);
    const slotKey = String(body.slot || '').slice(0, 64);
    const version = Number(body.version || 0);
    const reason = String(body.reason || 'Session expired').slice(0, 300);

    db.prepare(`
      INSERT INTO expiry_reports (user_id, slot_key, version, reason) VALUES (?, ?, ?, ?)
    `).run(user.id, slotKey, Number.isFinite(version) ? version : 0, reason);

    const slotId = Number(slotKey);
    let queued = false;
    if (Number.isInteger(slotId) && slotId > 0) {
      const slot = db.prepare(`SELECT id, version FROM cookie_sessions WHERE id = ?`).get(slotId);
      if (slot) {
        db.prepare(`
          UPDATE cookie_sessions
          SET last_report_reason = ?, last_reported_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), report_count = report_count + 1
          WHERE id = ?
        `).run(reason, slotId);
        // If server already holds a newer version than what the extension reported, queued=false causes immediate resync.
        queued = Number(slot.version) <= version;
      }
    }

    sendJson(res, 200, { success: true, queued });
    return true;
  }

  return false;
}

module.exports = { handleExtensionApi };
