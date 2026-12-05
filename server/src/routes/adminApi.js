'use strict';

const { HttpError, sendJson, sendText, readJson, getClientIp } = require('../http');
const { getSetting, setSetting } = require('../db');
const {
  PLAN_DEFAULTS,
  DEFAULT_TARIFFS,
  hashPassword,
  verifyPassword,
  validateCookieExport,
  computeDaysLeft,
  isUserExpired,
  normalizeTariffs
} = require('../security');
const { authenticateAdmin, createSession, buildUserDto } = require('../auth');
const { buildExtensionZipBuffer } = require('../buildExtensionZip');

async function formatAdminUserRow(store, u, counts = null) {
  const dto = buildUserDto(u);
  const { deviceCount, activeSessionCount } = counts || await store.getUserCounts(u.id);
  const expired = isUserExpired(u);
  return {
    ...dto,
    daysLeftRaw: computeDaysLeft(u.expires_at),
    expired,
    effectiveStatus: u.status !== 'active' ? 'suspended' : (expired ? 'expired' : 'active'),
    deviceCount,
    activeSessionCount,
    notes: u.notes || '',
    createdAt: u.created_at,
    updatedAt: u.updated_at
  };
}

function parseOptionalInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) ? n : NaN;
}

function computeExpiresAtFromInput(body) {
  if (body.expiresAt !== undefined) {
    if (!body.expiresAt) return null;
    const ms = Date.parse(body.expiresAt);
    if (!Number.isFinite(ms)) throw new HttpError(400, 'Invalid expiration date.');
    return new Date(ms).toISOString();
  }
  if (body.daysValid !== undefined) {
    if (body.daysValid === null || body.daysValid === '' || Number(body.daysValid) === 0) return null;
    const days = Number(body.daysValid);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new HttpError(400, 'Validity days must be between 1 and 3650 (or empty for lifetime).');
    }
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  }
  return undefined;
}

function csvCell(val) {
  const str = String(val ?? '');
  return '"' + str.replace(/"/g, '""') + '"';
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
}

async function handleAdminApi({ req, res, pathname, url, db: store, config }) {
  if (req.method === 'POST' && pathname === '/api/admin/login') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) throw new HttpError(400, 'Email and password are required.');

    const user = await store.getUserByEmail(email);
    if (!user || user.role !== 'admin' || !verifyPassword(password, user.password_hash)) {
      throw new HttpError(401, 'Invalid admin credentials.');
    }
    if (user.status !== 'active') throw new HttpError(403, 'Admin account is disabled.');

    const { token, expiresAt } = await createSession(store, {
      userId: user.id,
      kind: 'admin',
      userAgent: req.headers['user-agent'] || '',
      ip: getClientIp(req),
      ttlDays: 7
    });

    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
    const cookieFlags = `mk_admin_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=${7 * 86400}`;
    sendJson(res, 200, {
      success: true,
      token,
      expiresAt,
      admin: { id: user.id, name: user.name, email: user.email }
    }, { 'Set-Cookie': cookieFlags });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/admin/logout') {
    const admin = await authenticateAdmin(store, req);
    await store.deleteSession(admin.session_token);
    sendJson(res, 200, { success: true }, { 'Set-Cookie': 'mk_admin_token=; Path=/; HttpOnly; Max-Age=0' });
    return true;
  }

  if (!pathname.startsWith('/api/admin/')) return false;
  const admin = await authenticateAdmin(store, req);

  if (req.method === 'GET' && pathname === '/api/admin/me') {
    sendJson(res, 200, {
      success: true,
      admin: { id: admin.id, name: admin.name, email: admin.email }
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/extension-zip') {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket?.encrypted ? 'https' : 'http');
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`);
    const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(hostHeader);
    const defaultTarget = isLocalHost ? config.publicUrl : `${proto}://${hostHeader}`;
    const customServer = url.searchParams.get('server') || defaultTarget;
    let built;
    try {
      built = buildExtensionZipBuffer({ serverUrl: customServer });
    } catch (err) {
      if (err.status === 404) throw new HttpError(404, err.message);
      throw err;
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${built.filename}"`,
      'Content-Length': String(built.buffer.length),
      'Cache-Control': 'no-store'
    });
    res.end(built.buffer);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/overview') {
    const { allUsers, slotsStats, usageStats, reportsCount, recentLedger } = await store.getOverviewData();
    let activeMembers = 0;
    let suspendedMembers = 0;
    let expiredMembers = 0;
    let expiringSoon = 0;
    for (const u of allUsers) {
      if (u.role === 'admin') continue;
      if (u.status !== 'active') suspendedMembers++;
      else if (isUserExpired(u)) expiredMembers++;
      else {
        activeMembers++;
        const d = computeDaysLeft(u.expires_at);
        if (d !== null && d <= 3) expiringSoon++;
      }
    }

    sendJson(res, 200, {
      success: true,
      stats: {
        totalMembers: allUsers.filter(u => u.role !== 'admin').length,
        activeMembers,
        suspendedMembers,
        expiredMembers,
        expiringSoon,
        totalSlots: slotsStats?.total || 0,
        activeSlots: slotsStats?.active || 0,
        totalCharges: usageStats?.totalCharges || 0,
        totalCreditsSpent: usageStats?.totalCreditsSpent || 0,
        totalVideos: usageStats?.totalVideos || 0,
        total4kDownloads: usageStats?.total4kDownloads || 0,
        openReports: reportsCount || 0
      },
      recentLedger
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/users/export') {
    const rows = (await store.listUsersWithCounts()).map(item => item.user);
    const lines = [
      ['ID', 'Name', 'Email', 'Role', 'Status', 'Plan', 'Balance', 'ExpiresAt', 'MaxDevices', 'Notes', 'CreatedAt'].join(',')
    ];
    for (const r of rows) {
      lines.push([
        r.id, r.name, r.email, r.role, r.status, r.credit_plan,
        r.credit_plan === 'unlimited' ? 'Unlimited' : (r.credit_balance ?? 0),
        r.expires_at || 'Lifetime', r.max_devices, r.notes || '', r.created_at
      ].map(csvCell).join(','));
    }
    sendText(res, 200, lines.join('\r\n'), {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="pakflow-users.csv"'
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/users') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const statusFilter = String(url.searchParams.get('status') || '').trim();
    const planFilter = String(url.searchParams.get('plan') || '').trim();
    const includeAdmins = url.searchParams.get('includeAdmins') === '1';

    const rows = (await Promise.all(
      (await store.listUsersWithCounts()).map(item => formatAdminUserRow(store, item.user, item))
    ))
      .filter(u => {
        if (!includeAdmins && u.role === 'admin') return false;
        if (statusFilter && u.effectiveStatus !== statusFilter) return false;
        if (planFilter && u.creditPlan !== planFilter) return false;
        if (q) {
          const hay = `${u.name} ${u.email} ${u.notes}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    sendJson(res, 200, { success: true, users: rows });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/admin/users') {
    const body = await readJson(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const role = body.role === 'admin' ? 'admin' : 'member';
    const status = body.status === 'suspended' ? 'suspended' : 'active';
    const plan = PLAN_DEFAULTS[body.creditPlan] ? body.creditPlan : 'credits_45000';
    const planInfo = PLAN_DEFAULTS[plan];

    if (!email || !email.includes('@')) throw new HttpError(400, 'Please enter a valid email address.');
    if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
    if (await store.getUserByEmail(email)) throw new HttpError(409, 'A user with this email already exists.');

    const maxDevicesRaw = Number(body.maxDevices ?? 1);
    const maxDevices = Number.isInteger(maxDevicesRaw) && maxDevicesRaw >= 1 && maxDevicesRaw <= 50 ? maxDevicesRaw : 1;

    const assignedSlotId = parseOptionalInt(body.assignedSlotId);
    if (Number.isNaN(assignedSlotId)) throw new HttpError(400, 'Invalid assigned slot ID.');
    if (assignedSlotId !== null && !await store.getCookieSessionById(assignedSlotId)) {
      throw new HttpError(400, 'Assigned cookie session does not exist.');
    }

    let expiresAt = computeExpiresAtFromInput(body);
    if (expiresAt === undefined) {
      expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    }

    let balance = null;
    let planCredits = null;
    if (!planInfo.unlimited) {
      const customBal = body.creditBalance !== undefined && body.creditBalance !== '' && body.creditBalance !== null
        ? Number(body.creditBalance) : planInfo.credits;
      if (!Number.isInteger(customBal) || customBal < 0) {
        throw new HttpError(400, 'Credit balance must be a non-negative integer.');
      }
      balance = customBal;
      planCredits = planInfo.credits;
    }

    const created = await store.createUser({
      name: name || email.split('@')[0],
      email,
      passwordHash: hashPassword(password),
      role,
      status,
      creditPlan: plan,
      creditBalance: balance,
      planCredits,
      expiresAt,
      maxDevices,
      assignedSlotId,
      notes: String(body.notes || '').slice(0, 1000),
      ledgerNote: `Account created (${planInfo.label}) by ${admin.email}`
    });

    sendJson(res, 201, { success: true, user: await formatAdminUserRow(store, created) });
    return true;
  }

  const userDetailMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userDetailMatch) {
    const userId = Number(userDetailMatch[1]);
    const user = await store.getUserById(userId);
    if (!user) throw new HttpError(404, 'User not found.');

    if (req.method === 'GET') {
      const devices = await store.listUserDevices(userId);
      const sessions = await store.listUserSessions(userId);
      const ledger = await store.listUserLedger(userId, 50);
      sendJson(res, 200, {
        success: true,
        user: await formatAdminUserRow(store, user),
        devices,
        sessions: sessions.map(s => ({ ...s, tokenPreview: s.token.slice(0, 10) + '…' })),
        ledger
      });
      return true;
    }

    if (req.method === 'PATCH') {
      const body = await readJson(req);
      const nextName = body.name !== undefined ? String(body.name).trim() : user.name;
      const nextEmail = body.email !== undefined ? String(body.email).trim().toLowerCase() : user.email;
      if (!nextEmail || !nextEmail.includes('@')) throw new HttpError(400, 'Invalid email address.');

      if (nextEmail !== user.email) {
        const dup = await store.getUserByEmail(nextEmail);
        if (dup && dup.id !== userId) throw new HttpError(409, 'Email is already in use by another account.');
      }

      let nextPasswordHash = user.password_hash;
      if (body.password !== undefined && String(body.password).length > 0) {
        nextPasswordHash = hashPassword(String(body.password));
      }

      const nextStatus = body.status !== undefined
        ? (body.status === 'suspended' ? 'suspended' : 'active')
        : user.status;
      if (userId === admin.id && nextStatus !== 'active') {
        throw new HttpError(400, 'You cannot suspend your own active admin account.');
      }

      const nextRole = body.role !== undefined
        ? (body.role === 'admin' ? 'admin' : 'member')
        : user.role;
      if (userId === admin.id && nextRole !== 'admin') {
        throw new HttpError(400, 'You cannot remove admin role from your own account.');
      }

      const nextPlan = body.creditPlan !== undefined
        ? (PLAN_DEFAULTS[body.creditPlan] ? body.creditPlan : user.credit_plan)
        : user.credit_plan;
      const planInfo = PLAN_DEFAULTS[nextPlan];

      let nextBalance = user.credit_balance;
      let nextPlanCredits = user.plan_credits;
      let ledgerNote = null;

      if (body.resetPlanCredits === true || (body.creditPlan !== undefined && body.creditPlan !== user.credit_plan && body.creditBalance === undefined)) {
        nextBalance = planInfo.unlimited ? null : planInfo.credits;
        nextPlanCredits = planInfo.unlimited ? null : planInfo.credits;
        ledgerNote = `Assigned ${planInfo.label} (reset to ${planInfo.unlimited ? 'Unlimited' : planInfo.credits})`;
      } else if (body.creditBalance !== undefined) {
        if (planInfo.unlimited) {
          nextBalance = null;
          nextPlanCredits = null;
        } else {
          const parsedBal = Number(body.creditBalance);
          if (!Number.isInteger(parsedBal) || parsedBal < 0) {
            throw new HttpError(400, 'Credit balance must be a non-negative integer.');
          }
          nextBalance = parsedBal;
          nextPlanCredits = planInfo.credits;
          ledgerNote = `Balance set to ${parsedBal} by ${admin.email}`;
        }
      } else if (!planInfo.unlimited && nextPlanCredits === null) {
        nextPlanCredits = planInfo.credits;
        nextBalance = nextBalance ?? planInfo.credits;
      }

      let nextExpiresAt = user.expires_at;
      const computedExpiry = computeExpiresAtFromInput(body);
      if (computedExpiry !== undefined) {
        nextExpiresAt = computedExpiry;
      } else if (body.extendDays !== undefined) {
        const addDays = Number(body.extendDays);
        if (!Number.isFinite(addDays) || addDays === 0) throw new HttpError(400, 'Invalid extendDays.');
        const baseMs = user.expires_at && Date.parse(user.expires_at) > Date.now()
          ? Date.parse(user.expires_at)
          : Date.now();
        nextExpiresAt = new Date(baseMs + addDays * 24 * 60 * 60 * 1000).toISOString();
      }

      const nextMaxDevices = body.maxDevices !== undefined
        ? Math.max(1, Math.min(50, Number(body.maxDevices) || 1))
        : user.max_devices;

      let nextAssignedSlotId = user.assigned_slot_id;
      if (body.assignedSlotId !== undefined) {
        nextAssignedSlotId = parseOptionalInt(body.assignedSlotId);
        if (Number.isNaN(nextAssignedSlotId)) throw new HttpError(400, 'Invalid assigned slot ID.');
        if (nextAssignedSlotId !== null && !await store.getCookieSessionById(nextAssignedSlotId)) {
          throw new HttpError(400, 'Assigned cookie session not found.');
        }
      }

      const nextNotes = body.notes !== undefined ? String(body.notes || '').slice(0, 1000) : user.notes;
      const updated = await store.updateUser(userId, {
        name: nextName,
        email: nextEmail,
        passwordHash: nextPasswordHash,
        role: nextRole,
        status: nextStatus,
        creditPlan: nextPlan,
        creditBalance: nextBalance,
        planCredits: nextPlanCredits,
        expiresAt: nextExpiresAt,
        maxDevices: nextMaxDevices,
        assignedSlotId: nextAssignedSlotId,
        notes: nextNotes
      }, ledgerNote);

      sendJson(res, 200, { success: true, user: await formatAdminUserRow(store, updated) });
      return true;
    }

    if (req.method === 'DELETE') {
      if (userId === admin.id) throw new HttpError(400, 'You cannot delete your own admin account.');
      await store.deleteUser(userId);
      sendJson(res, 200, { success: true });
      return true;
    }
  }

  const adjustMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/adjust-credits$/);
  if (adjustMatch) {
    const userId = Number(adjustMatch[1]);
    const body = await readJson(req);
    const mode = body.mode === 'reset_plan' ? 'reset_plan' : 'delta';
    const note = String(body.note || '').trim().slice(0, 300);
    const updated = await store.adjustUserCredits({ userId, mode, delta: Number(body.delta), note, adminEmail: admin.email });
    sendJson(res, 200, { success: true, user: await formatAdminUserRow(store, updated) });
    return true;
  }

  const resetDevMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/reset-devices$/);
  if (resetDevMatch) {
    const userId = Number(resetDevMatch[1]);
    const body = await readJson(req);
    const user = await store.getUserById(userId);
    if (!user) throw new HttpError(404, 'User not found.');
    await store.resetUserDevices(userId, body.deviceId || null, Boolean(body.revokeSessions));
    const updated = await store.getUserById(userId);
    sendJson(res, 200, { success: true, user: await formatAdminUserRow(store, updated) });
    return true;
  }

  const revokeSessMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/revoke-sessions$/);
  if (revokeSessMatch) {
    const userId = Number(revokeSessMatch[1]);
    const user = await store.getUserById(userId);
    if (!user) throw new HttpError(404, 'User not found.');
    await store.revokeUserSessions(userId);
    const updated = await store.getUserById(userId);
    sendJson(res, 200, { success: true, user: await formatAdminUserRow(store, updated) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/cookies') {
    sendJson(res, 200, { success: true, sessions: await store.listCookieSessionsSummary() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/admin/cookies/validate') {
    const body = await readJson(req, 2 * 1024 * 1024);
    const validated = validateCookieExport(body.cookiesJson ?? body.cookies);
    sendJson(res, 200, {
      success: true,
      cookieCount: validated.cookieCount,
      skippedNonGoogle: validated.skippedNonGoogle,
      earliestExpiry: validated.earliestExpiry,
      allExpired: validated.allExpired
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/admin/cookies') {
    const body = await readJson(req, 2 * 1024 * 1024);
    const name = String(body.name || '').trim() || 'Flow Session';
    const status = ['active', 'disabled', 'expired'].includes(body.status) ? body.status : 'active';
    const notes = String(body.notes || '').slice(0, 1000);
    const validated = validateCookieExport(body.cookiesJson ?? body.cookies);

    const created = await store.createCookieSession({
      name,
      cookiesJson: JSON.stringify(validated.cookies),
      cookieCount: validated.cookieCount,
      status,
      earliestExpiry: validated.earliestExpiry,
      notes
    });
    sendJson(res, 201, {
      success: true,
      session: created,
      validation: { allExpired: validated.allExpired, skippedNonGoogle: validated.skippedNonGoogle }
    });
    return true;
  }

  const cookieItemMatch = pathname.match(/^\/api\/admin\/cookies\/(\d+)$/);
  if (cookieItemMatch) {
    const id = Number(cookieItemMatch[1]);
    const existing = await store.getCookieSessionById(id);
    if (!existing) throw new HttpError(404, 'Cookie session not found.');

    if (req.method === 'GET') {
      sendJson(res, 200, {
        success: true,
        session: { ...existing, cookies: JSON.parse(existing.cookies_json) }
      });
      return true;
    }

    if (req.method === 'PATCH') {
      const body = await readJson(req, 2 * 1024 * 1024);
      const nextName = body.name !== undefined ? (String(body.name).trim() || existing.name) : existing.name;
      const nextStatus = body.status !== undefined && ['active', 'disabled', 'expired'].includes(body.status)
        ? body.status : existing.status;
      const nextNotes = body.notes !== undefined ? String(body.notes || '').slice(0, 1000) : existing.notes;

      let nextCookiesJson = existing.cookies_json;
      let nextCookieCount = existing.cookie_count;
      let nextVersion = existing.version;
      let nextEarliestExpiry = existing.earliest_expiry;
      let clearReports = false;

      if (body.cookiesJson !== undefined && String(body.cookiesJson).trim() !== '') {
        const validated = validateCookieExport(body.cookiesJson);
        nextCookiesJson = JSON.stringify(validated.cookies);
        nextCookieCount = validated.cookieCount;
        nextVersion = existing.version + 1;
        nextEarliestExpiry = validated.earliestExpiry;
        clearReports = true;
      }

      const updated = await store.updateCookieSession(id, {
        name: nextName,
        cookiesJson: nextCookiesJson,
        cookieCount: nextCookieCount,
        version: nextVersion,
        status: nextStatus,
        earliestExpiry: nextEarliestExpiry,
        notes: nextNotes,
        clearReports
      });
      sendJson(res, 200, { success: true, session: updated });
      return true;
    }

    if (req.method === 'DELETE') {
      await store.deleteCookieSession(id);
      sendJson(res, 200, { success: true });
      return true;
    }
  }

  if (req.method === 'GET' && pathname === '/api/admin/ledger') {
    const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit') || 100)));
    const kind = String(url.searchParams.get('kind') || '').trim();
    const userId = Number(url.searchParams.get('userId') || 0);
    sendJson(res, 200, { success: true, entries: await store.listLedger({ kind, userId, limit }) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/reports') {
    sendJson(res, 200, { success: true, reports: await store.listExpiryReports(100) });
    return true;
  }

  if (req.method === 'DELETE' && pathname === '/api/admin/reports') {
    await store.clearExpiryReports();
    sendJson(res, 200, { success: true });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/admin/settings') {
    sendJson(res, 200, {
      success: true,
      tariffs: normalizeTariffs(await getSetting(store, 'tariffs', DEFAULT_TARIFFS)),
      proxy: await getSetting(store, 'proxy', { enabled: false, scheme: 'PROXY', host: '', port: 3128, username: '', password: '' }),
      channel: await getSetting(store, 'channel', { enabled: false, title: '', link: '' }),
      portal: await getSetting(store, 'portal', { brandName: 'Pakflow', supportUrl: '' })
    });
    return true;
  }

  if (req.method === 'PUT' && pathname === '/api/admin/settings') {
    const body = await readJson(req);
    if (body.tariffs !== undefined) {
      await setSetting(store, 'tariffs', normalizeTariffs(body.tariffs));
    }
    if (body.proxy !== undefined) {
      const p = body.proxy || {};
      const scheme = ['PROXY', 'HTTPS', 'SOCKS5'].includes(String(p.scheme || '').toUpperCase())
        ? String(p.scheme).toUpperCase() : 'PROXY';
      const port = Number(p.port || 3128);
      if (p.enabled && (!String(p.host || '').trim() || !Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new HttpError(400, 'Valid proxy host and port (1-65535) are required when proxy is enabled.');
      }
      await setSetting(store, 'proxy', {
        enabled: Boolean(p.enabled),
        scheme,
        host: String(p.host || '').trim(),
        port: Number.isInteger(port) ? port : 3128,
        username: String(p.username || '').trim(),
        password: String(p.password || '').trim()
      });
    }
    if (body.channel !== undefined) {
      const c = body.channel || {};
      await setSetting(store, 'channel', {
        enabled: Boolean(c.enabled),
        title: String(c.title || 'Follow Pakflow on WhatsApp').trim(),
        link: String(c.link || '').trim()
      });
    }
    if (body.portal !== undefined) {
      const pt = body.portal || {};
      await setSetting(store, 'portal', {
        brandName: String(pt.brandName || 'Pakflow').trim(),
        supportUrl: String(pt.supportUrl || '').trim()
      });
    }
    if (body.newAdminPassword) {
      const cur = String(body.currentAdminPassword || '');
      if (!verifyPassword(cur, admin.password_hash)) {
        throw new HttpError(400, 'Current admin password is incorrect.');
      }
      await store.updatePasswordById(admin.id, hashPassword(String(body.newAdminPassword)));
    }

    sendJson(res, 200, {
      success: true,
      tariffs: normalizeTariffs(await getSetting(store, 'tariffs', DEFAULT_TARIFFS)),
      proxy: await getSetting(store, 'proxy', {}),
      channel: await getSetting(store, 'channel', {}),
      portal: await getSetting(store, 'portal', {})
    });
    return true;
  }

  return false;
}

module.exports = { handleAdminApi };
