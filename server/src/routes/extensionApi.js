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

async function getTariffs(store) {
  return normalizeTariffs(await getSetting(store, 'tariffs', DEFAULT_TARIFFS));
}

async function getCreditsResponse(store, user) {
  const dto = buildUserDto(user);
  const tariffs = await getTariffs(store);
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

async function getSlotCookiesForUser(store, user, slotKey) {
  const slotId = Number(slotKey);
  if (!Number.isInteger(slotId) || slotId <= 0) {
    throw new HttpError(400, 'Invalid session slot ID.');
  }
  if (user.assigned_slot_id && Number(user.assigned_slot_id) !== slotId) {
    throw new HttpError(403, 'You do not have access to that session slot.');
  }

  const slot = await store.getActiveCookieSessionById(slotId);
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

async function handleExtensionApi({ req, res, pathname, url, db: store, config }) {
  if (req.method === 'GET' && pathname === '/api/channel') {
    const channel = await getSetting(store, 'channel', { enabled: false, title: '', link: '' });
    sendJson(res, 200, { success: true, channel });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/user/login') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const deviceId = String(body.deviceId || '').trim();

    if (!email || !password) {
      throw new HttpError(400, 'Email and password are required.');
    }

    const user = await store.getUserByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw new HttpError(401, 'Invalid email or password.');
    }

    assertUserEligible(user);
    const ip = getClientIp(req);
    await registerUserDevice(store, user, deviceId, ip);

    const { token, expiresAt } = await createSession(store, {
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

  if (req.method === 'GET' && pathname === '/api/extension/session.php') {
    const user = await authenticateMember(store, req);
    const { slots, activeSlot } = await getAvailableSlotsForUser(store, user);
    sendJson(res, 200, {
      success: true,
      user: buildUserDto(user),
      activeSlot,
      slots
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/user/me') {
    const user = await authenticateMember(store, req);
    sendJson(res, 200, {
      success: true,
      user: buildUserDto(user)
    });
    return true;
  }

  if (req.method === 'GET' && (pathname === '/api/user/cookie-sessions' || pathname === '/api/cookies')) {
    const user = await authenticateMember(store, req);
    const { slots, activeSlot } = await getAvailableSlotsForUser(store, user);
    sendJson(res, 200, {
      success: true,
      activeSlot,
      sessions: slots
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/extension/slot.php') {
    const user = await authenticateMember(store, req);
    const body = await readJson(req);
    const slotId = Number(body.slot);
    if (!Number.isInteger(slotId) || slotId <= 0) {
      throw new HttpError(400, 'Invalid slot selection.');
    }
    if (user.assigned_slot_id && Number(user.assigned_slot_id) !== slotId) {
      throw new HttpError(403, 'You cannot switch away from your assigned slot.');
    }
    const exists = await store.getActiveCookieSessionById(slotId);
    if (!exists) throw new HttpError(404, 'Selected session is not active.');

    await store.setUserActiveSlot(user.id, slotId);
    sendJson(res, 200, { success: true, activeSlot: String(slotId) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/extension/cookies.php') {
    const user = await authenticateMember(store, req);
    const slotParam = url.searchParams.get('slot') || '';
    sendJson(res, 200, await getSlotCookiesForUser(store, user, slotParam));
    return true;
  }

  const cookieByIdMatch = req.method === 'GET' && pathname.match(/^\/api\/cookies\/([^/]+)$/);
  if (cookieByIdMatch) {
    const user = await authenticateMember(store, req);
    const slotParam = decodeURIComponent(cookieByIdMatch[1]);
    sendJson(res, 200, await getSlotCookiesForUser(store, user, slotParam));
    return true;
  }

  if (req.method === 'GET' && (pathname === '/api/extension/credits.php' || pathname === '/api/user/credits' || pathname === '/api/credits')) {
    const user = await authenticateMember(store, req);
    sendJson(res, 200, await getCreditsResponse(store, user));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/extension/charge.php') {
    const authedUser = await authenticateMember(store, req);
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

    const tariffs = await getTariffs(store);
    let cost;
    if (isDownload4k) {
      cost = tariffs.downloadCosts.video4k;
    } else if (Object.hasOwn(tariffs.modelCosts, model)) {
      cost = tariffs.modelCosts[model];
    } else {
      throw new HttpError(400, 'Unknown display model.');
    }

    const outcome = await store.chargeCredits({
      userId: authedUser.id,
      chargeId,
      isDownload4k,
      model,
      cost,
      assertEligibleFn: assertUserEligible
    });

    const dto = buildUserDto(outcome.user);
    sendJson(res, 200, {
      success: true,
      ...(outcome.duplicate ? { duplicate: true } : {}),
      balance: dto.balance,
      deducted: outcome.deducted,
      cost: outcome.deducted,
      unlimited: dto.unlimited,
      plan: dto.plan,
      planCredits: dto.planCredits,
      modelCosts: tariffs.modelCosts,
      downloadCosts: tariffs.downloadCosts
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/extension/proxy.php') {
    await authenticateMember(store, req);
    const proxy = await getSetting(store, 'proxy', { enabled: false });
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

  if (req.method === 'POST' && pathname === '/api/extension/report.php') {
    const user = await authenticateMember(store, req);
    const body = await readJson(req);
    const slotKey = String(body.slot || '').slice(0, 64);
    const version = Number(body.version || 0);
    const reason = String(body.reason || 'Session expired').slice(0, 300);

    const result = await store.recordExpiryReport({
      userId: user.id,
      slotKey,
      version: Number.isFinite(version) ? version : 0,
      reason
    });

    sendJson(res, 200, { success: true, queued: result.queued });
    return true;
  }

  return false;
}

module.exports = { handleExtensionApi };
