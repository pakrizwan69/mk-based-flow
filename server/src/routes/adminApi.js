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

function formatAdminUserRow(db, u) {
  const dto = buildUserDto(u);
  const devRow = db.prepare(`SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ?`).get(u.id);
  const sessRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND kind != 'admin' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).get(u.id);
  const expired = isUserExpired(u);
  return {
    ...dto,
    daysLeftRaw: computeDaysLeft(u.expires_at),
    expired,
    effectiveStatus: u.status !== 'active' ? 'suspended' : (expired ? 'expired' : 'active'),
    deviceCount: devRow?.cnt || 0,
    activeSessionCount: sessRow?.cnt || 0,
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

async function handleAdminApi({ req, res, pathname, url, db, config }) {
  // Admin Login
  if (req.method === 'POST' && pathname === '/api/admin/login') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) throw new HttpError(400, 'Email and password are required.');

    const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
    if (!user || user.role !== 'admin' || !verifyPassword(password, user.password_hash)) {
      throw new HttpError(401, 'Invalid admin credentials.');
    }
    if (user.status !== 'active') throw new HttpError(403, 'Admin account is disabled.');

    const { token, expiresAt } = createSession(db, {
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

  // Admin Logout
  if (req.method === 'POST' && pathname === '/api/admin/logout') {
    const admin = authenticateAdmin(db, req);
    db.prepare(`DELETE FROM sessions WHERE token = ?`).run(admin.session_token);
    sendJson(res, 200, { success: true }, { 'Set-Cookie': 'mk_admin_token=; Path=/; HttpOnly; Max-Age=0' });
    return true;
  }

  // All remaining /api/admin/* endpoints require admin auth
  if (!pathname.startsWith('/api/admin/')) return false;
  const admin = authenticateAdmin(db, req);

  if (req.method === 'GET' && pathname === '/api/admin/me') {
    sendJson(res, 200, {
      success: true,
      admin: { id: admin.id, name: admin.name, email: admin.email }
    });
    return true;
  }

  // Download pre-configured Chrome extension ZIP
  if (req.method === 'GET' && pathname === '/api/admin/extension-zip') {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket?.encrypted ? 'https' : 'http');
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`);
    const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(hostHeader);
    const defaultTarget = isLocalHost ? config.publicUrl : `${proto}://${hostHeader}`;
    const customServer = url.searchParams.get('server') || defaultTarget;
    const built = buildExtensionZipBuffer({ serverUrl: customServer });
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${built.filename}"`,
      'Content-Length': String(built.buffer.length),
      'Cache-Control': 'no-store'
    });
    res.end(built.buffer);
    return true;
  }

  // Overview stats
  if (req.method === 'GET' && pathname === '/api/admin/overview') {
    const allUsers = db.prepare(`SELECT * FROM users`).all();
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

    const slotsStats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
      FROM cookie_sessions
    `).get();

    const usageStats = db.prepare(`
      SELECT
        COUNT(*) AS totalCharges,
        COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS totalCreditsSpent,
        SUM(CASE WHEN kind = 'generation' THEN 1 ELSE 0 END) AS totalVideos,
        SUM(CASE WHEN kind = 'download_4k' THEN 1 ELSE 0 END) AS total4kDownloads
      FROM credit_ledger
      WHERE kind IN ('generation', 'download_4k')
    `).get();

    const reportsCount = db.prepare(`SELECT COUNT(*) AS cnt FROM expiry_reports`).get();
    const recentLedger = db.prepare(`
      SELECT l.*, u.email AS user_email, u.name AS user_name
      FROM credit_ledger l
      JOIN users u ON u.id = l.user_id
      ORDER BY l.id DESC
      LIMIT 15
    `).all();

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
        openReports: reportsCount?.cnt || 0
      },
      recentLedger
    });
    return true;
  }

  // Export Users CSV
  if (req.method === 'GET' && pathname === '/api/admin/users/export') {
    const rows = db.prepare(`SELECT * FROM users ORDER BY id DESC`).all();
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
      'Content-Disposition': 'attachment; filename="flowbyaura-users.csv"'
    });
    return true;
  }

  // List Users
  if (req.method === 'GET' && pathname === '/api/admin/users') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const statusFilter = String(url.searchParams.get('status') || '').trim();
    const planFilter = String(url.searchParams.get('plan') || '').trim();
    const includeAdmins = url.searchParams.get('includeAdmins') === '1';

    let rows = db.prepare(`SELECT * FROM users ORDER BY id DESC`).all();
    rows = rows.map(u => formatAdminUserRow(db, u)).filter(u => {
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

  // Create User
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

    const existing = db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
    if (existing) throw new HttpError(409, 'A user with this email already exists.');

    const maxDevicesRaw = Number(body.maxDevices ?? 1);
    const maxDevices = Number.isInteger(maxDevicesRaw) && maxDevicesRaw >= 1 && maxDevicesRaw <= 50 ? maxDevicesRaw : 1;

    const assignedSlotId = parseOptionalInt(body.assignedSlotId);
    if (Number.isNaN(assignedSlotId)) throw new HttpError(400, 'Invalid assigned slot ID.');
    if (assignedSlotId !== null) {
      const slotExists = db.prepare(`SELECT id FROM cookie_sessions WHERE id = ?`).get(assignedSlotId);
      if (!slotExists) throw new HttpError(400, 'Assigned cookie session does not exist.');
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

    const passwordHash = hashPassword(password);
    const notes = String(body.notes || '').slice(0, 1000);

    db.exec('BEGIN IMMEDIATE');
    let createdId;
    try {
      const info = db.prepare(`
        INSERT INTO users (name, email, password_hash, role, status, credit_plan, credit_balance, plan_credits, expires_at, max_devices, assigned_slot_id, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(name || email.split('@')[0], email, passwordHash, role, status, plan, balance, planCredits, expiresAt, maxDevices, assignedSlotId, notes);
      createdId = info.lastInsertRowid;

      db.prepare(`
        INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
        VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
      `).run(createdId, balance ?? 0, balance, `Account created (${planInfo.label}) by ${admin.email}`);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      throw err;
    }

    const created = db.prepare(`SELECT * FROM users WHERE id = ?`).get(createdId);
    sendJson(res, 201, { success: true, user: formatAdminUserRow(db, created) });
    return true;
  }

  // User Detail / Update / Delete / Actions
  const userDetailMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userDetailMatch) {
    const userId = Number(userDetailMatch[1]);
    const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (!user) throw new HttpError(404, 'User not found.');

    if (req.method === 'GET') {
      const devices = db.prepare(`SELECT * FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC`).all(userId);
      const sessions = db.prepare(`
        SELECT token, kind, device_id, user_agent, ip, created_at, last_seen_at, expires_at
        FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC
      `).all(userId);
      const ledger = db.prepare(`
        SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50
      `).all(userId);
      sendJson(res, 200, {
        success: true,
        user: formatAdminUserRow(db, user),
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
        const dup = db.prepare(`SELECT id FROM users WHERE email = ? AND id != ?`).get(nextEmail, userId);
        if (dup) throw new HttpError(409, 'Email is already in use by another account.');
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
        if (nextAssignedSlotId !== null) {
          const exists = db.prepare(`SELECT id FROM cookie_sessions WHERE id = ?`).get(nextAssignedSlotId);
          if (!exists) throw new HttpError(400, 'Assigned cookie session not found.');
        }
      }

      const nextNotes = body.notes !== undefined ? String(body.notes || '').slice(0, 1000) : user.notes;

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          UPDATE users SET
            name = ?, email = ?, password_hash = ?, role = ?, status = ?,
            credit_plan = ?, credit_balance = ?, plan_credits = ?,
            expires_at = ?, max_devices = ?, assigned_slot_id = ?, notes = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `).run(
          nextName, nextEmail, nextPasswordHash, nextRole, nextStatus,
          nextPlan, nextBalance, nextPlanCredits,
          nextExpiresAt, nextMaxDevices, nextAssignedSlotId, nextNotes,
          userId
        );

        if (ledgerNote) {
          db.prepare(`
            INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
            VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
          `).run(userId, nextBalance ?? 0, nextBalance, ledgerNote);
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }

      const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      sendJson(res, 200, { success: true, user: formatAdminUserRow(db, updated) });
      return true;
    }

    if (req.method === 'DELETE') {
      if (userId === admin.id) throw new HttpError(400, 'You cannot delete your own admin account.');
      db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
      sendJson(res, 200, { success: true });
      return true;
    }
  }

  // Adjust credits endpoint
  const adjustMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/adjust-credits$/);
  if (adjustMatch) {
    const userId = Number(adjustMatch[1]);
    const body = await readJson(req);
    const mode = body.mode === 'reset_plan' ? 'reset_plan' : 'delta';
    const note = String(body.note || '').trim().slice(0, 300);

    let updated;
    db.exec('BEGIN IMMEDIATE');
    try {
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      if (!user) throw new HttpError(404, 'User not found.');
      const planInfo = PLAN_DEFAULTS[user.credit_plan] || PLAN_DEFAULTS.credits_45000;

      if (mode === 'reset_plan') {
        const nextBal = planInfo.unlimited ? null : planInfo.credits;
        db.prepare(`
          UPDATE users SET credit_balance = ?, plan_credits = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
        `).run(nextBal, nextBal, userId);
        db.prepare(`
          INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
          VALUES (?, NULL, 'plan_assign', NULL, ?, ?, ?)
        `).run(userId, nextBal ?? 0, nextBal, note || `Reset balance to ${planInfo.label} by ${admin.email}`);
      } else {
        if (planInfo.unlimited) {
          throw new HttpError(400, 'User is on Unlimited plan. Switch to a numeric plan first to adjust credits.');
        }
        const delta = Number(body.delta);
        if (!Number.isInteger(delta) || delta === 0) {
          throw new HttpError(400, 'Credit delta must be a non-zero whole number.');
        }
        const current = Number(user.credit_balance ?? 0);
        const nextBal = Math.max(0, current + delta);
        const actualDelta = nextBal - current;
        db.prepare(`
          UPDATE users SET credit_balance = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?
        `).run(nextBal, userId);
        db.prepare(`
          INSERT INTO credit_ledger (user_id, charge_id, kind, model, amount, balance_after, note)
          VALUES (?, NULL, 'admin_adjust', NULL, ?, ?, ?)
        `).run(userId, actualDelta, nextBal, note || `Manual adjustment (${actualDelta > 0 ? '+' : ''}${actualDelta}) by ${admin.email}`);
      }
      db.exec('COMMIT');
      updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      throw err;
    }

    sendJson(res, 200, { success: true, user: formatAdminUserRow(db, updated) });
    return true;
  }

  // Reset bound devices
  const resetDevMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/reset-devices$/);
  if (resetDevMatch) {
    const userId = Number(resetDevMatch[1]);
    const body = await readJson(req);
    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) throw new HttpError(404, 'User not found.');

    if (body.deviceId) {
      db.prepare(`DELETE FROM user_devices WHERE user_id = ? AND device_id = ?`).run(userId, String(body.deviceId));
    } else {
      db.prepare(`DELETE FROM user_devices WHERE user_id = ?`).run(userId);
    }
    if (body.revokeSessions) {
      db.prepare(`DELETE FROM sessions WHERE user_id = ? AND kind != 'admin'`).run(userId);
    }
    const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    sendJson(res, 200, { success: true, user: formatAdminUserRow(db, updated) });
    return true;
  }

  // Revoke active member sessions (force logout)
  const revokeSessMatch = req.method === 'POST' && pathname.match(/^\/api\/admin\/users\/(\d+)\/revoke-sessions$/);
  if (revokeSessMatch) {
    const userId = Number(revokeSessMatch[1]);
    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) throw new HttpError(404, 'User not found.');
    db.prepare(`DELETE FROM sessions WHERE user_id = ? AND kind != 'admin'`).run(userId);
    const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    sendJson(res, 200, { success: true, user: formatAdminUserRow(db, updated) });
    return true;
  }

  // Cookie Sessions CRUD
  if (req.method === 'GET' && pathname === '/api/admin/cookies') {
    const rows = db.prepare(`
      SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
      FROM cookie_sessions
      ORDER BY id ASC
    `).all();
    sendJson(res, 200, { success: true, sessions: rows });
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

    const info = db.prepare(`
      INSERT INTO cookie_sessions (name, cookies_json, cookie_count, version, status, earliest_expiry, notes)
      VALUES (?, ?, ?, 1, ?, ?, ?)
    `).run(name, JSON.stringify(validated.cookies), validated.cookieCount, status, validated.earliestExpiry, notes);

    const created = db.prepare(`
      SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
      FROM cookie_sessions WHERE id = ?
    `).get(info.lastInsertRowid);
    sendJson(res, 201, { success: true, session: created, validation: { allExpired: validated.allExpired, skippedNonGoogle: validated.skippedNonGoogle } });
    return true;
  }

  const cookieItemMatch = pathname.match(/^\/api\/admin\/cookies\/(\d+)$/);
  if (cookieItemMatch) {
    const id = Number(cookieItemMatch[1]);
    const existing = db.prepare(`SELECT * FROM cookie_sessions WHERE id = ?`).get(id);
    if (!existing) throw new HttpError(404, 'Cookie session not found.');

    if (req.method === 'GET') {
      sendJson(res, 200, {
        success: true,
        session: {
          ...existing,
          cookies: JSON.parse(existing.cookies_json)
        }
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

      db.prepare(`
        UPDATE cookie_sessions SET
          name = ?, cookies_json = ?, cookie_count = ?, version = ?, status = ?,
          earliest_expiry = ?, notes = ?,
          last_report_reason = CASE WHEN ? THEN '' ELSE last_report_reason END,
          report_count = CASE WHEN ? THEN 0 ELSE report_count END,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ?
      `).run(
        nextName, nextCookiesJson, nextCookieCount, nextVersion, nextStatus,
        nextEarliestExpiry, nextNotes, clearReports ? 1 : 0, clearReports ? 1 : 0, id
      );

      const updated = db.prepare(`
        SELECT id, name, cookie_count, version, status, earliest_expiry, notes, last_report_reason, last_reported_at, report_count, created_at, updated_at
        FROM cookie_sessions WHERE id = ?
      `).get(id);
      sendJson(res, 200, { success: true, session: updated });
      return true;
    }

    if (req.method === 'DELETE') {
      db.prepare(`UPDATE users SET assigned_slot_id = NULL WHERE assigned_slot_id = ?`).run(id);
      db.prepare(`UPDATE users SET active_slot_id = NULL WHERE active_slot_id = ?`).run(id);
      db.prepare(`DELETE FROM cookie_sessions WHERE id = ?`).run(id);
      sendJson(res, 200, { success: true });
      return true;
    }
  }

  // Global Ledger
  if (req.method === 'GET' && pathname === '/api/admin/ledger') {
    const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit') || 100)));
    const kindFilter = String(url.searchParams.get('kind') || '').trim();
    const userIdFilter = Number(url.searchParams.get('userId') || 0);

    const conditions = [];
    const params = [];
    if (kindFilter) { conditions.push('l.kind = ?'); params.push(kindFilter); }
    if (userIdFilter > 0) { conditions.push('l.user_id = ?'); params.push(userIdFilter); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = db.prepare(`
      SELECT l.*, u.email AS user_email, u.name AS user_name
      FROM credit_ledger l
      JOIN users u ON u.id = l.user_id
      ${where}
      ORDER BY l.id DESC
      LIMIT ?
    `).all(...params, limit);

    sendJson(res, 200, { success: true, entries: rows });
    return true;
  }

  // Expiry Reports
  if (req.method === 'GET' && pathname === '/api/admin/reports') {
    const reports = db.prepare(`
      SELECT r.*, u.email AS user_email
      FROM expiry_reports r
      LEFT JOIN users u ON u.id = r.user_id
      ORDER BY r.id DESC
      LIMIT 100
    `).all();
    sendJson(res, 200, { success: true, reports });
    return true;
  }

  if (req.method === 'DELETE' && pathname === '/api/admin/reports') {
    db.prepare(`DELETE FROM expiry_reports`).run();
    db.prepare(`UPDATE cookie_sessions SET report_count = 0, last_report_reason = ''`).run();
    sendJson(res, 200, { success: true });
    return true;
  }

  // Settings (tariffs, proxy, channel, admin password)
  if (req.method === 'GET' && pathname === '/api/admin/settings') {
    sendJson(res, 200, {
      success: true,
      tariffs: normalizeTariffs(getSetting(db, 'tariffs', DEFAULT_TARIFFS)),
      proxy: getSetting(db, 'proxy', { enabled: false, scheme: 'PROXY', host: '', port: 3128, username: '', password: '' }),
      channel: getSetting(db, 'channel', { enabled: false, title: '', link: '' }),
      portal: getSetting(db, 'portal', { brandName: 'FlowbyAura', supportUrl: '' })
    });
    return true;
  }

  if (req.method === 'PUT' && pathname === '/api/admin/settings') {
    const body = await readJson(req);
    if (body.tariffs !== undefined) {
      setSetting(db, 'tariffs', normalizeTariffs(body.tariffs));
    }
    if (body.proxy !== undefined) {
      const p = body.proxy || {};
      const scheme = ['PROXY', 'HTTPS', 'SOCKS5'].includes(String(p.scheme || '').toUpperCase())
        ? String(p.scheme).toUpperCase() : 'PROXY';
      const port = Number(p.port || 3128);
      if (p.enabled && (!String(p.host || '').trim() || !Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new HttpError(400, 'Valid proxy host and port (1-65535) are required when proxy is enabled.');
      }
      setSetting(db, 'proxy', {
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
      setSetting(db, 'channel', {
        enabled: Boolean(c.enabled),
        title: String(c.title || 'Follow FlowbyAura on WhatsApp').trim(),
        link: String(c.link || '').trim()
      });
    }
    if (body.portal !== undefined) {
      const pt = body.portal || {};
      setSetting(db, 'portal', {
        brandName: String(pt.brandName || 'FlowbyAura').trim(),
        supportUrl: String(pt.supportUrl || '').trim()
      });
    }
    if (body.newAdminPassword) {
      const cur = String(body.currentAdminPassword || '');
      if (!verifyPassword(cur, admin.password_hash)) {
        throw new HttpError(400, 'Current admin password is incorrect.');
      }
      const nextHash = hashPassword(String(body.newAdminPassword));
      db.prepare(`UPDATE users SET password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(nextHash, admin.id);
    }

    sendJson(res, 200, {
      success: true,
      tariffs: normalizeTariffs(getSetting(db, 'tariffs', DEFAULT_TARIFFS)),
      proxy: getSetting(db, 'proxy', {}),
      channel: getSetting(db, 'channel', {}),
      portal: getSetting(db, 'portal', {})
    });
    return true;
  }

  return false;
}

module.exports = { handleAdminApi };
