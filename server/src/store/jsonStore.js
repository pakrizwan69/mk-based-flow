'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HttpError } = require('../http');
const { PLAN_DEFAULTS } = require('../security');

function nowIso() {
  return new Date().toISOString();
}

function createEmptyState() {
  return {
    counters: { users: 0, user_devices: 0, cookie_sessions: 0, credit_ledger: 0, expiry_reports: 0 },
    users: [],
    sessions: [],
    user_devices: [],
    cookie_sessions: [],
    credit_ledger: [],
    expiry_reports: [],
    settings: {}
  };
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function createJsonStore({ jsonPath }) {
  const isMemory = jsonPath === ':memory:';
  let state = createEmptyState();

  if (!isMemory) {
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    if (fs.existsSync(jsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = { ...createEmptyState(), ...parsed };
        }
      } catch (err) {
        console.warn('[jsonStore] Could not read existing store file, starting fresh:', err.message);
      }
    }
  }

  function persist() {
    if (isMemory) return;
    const tmp = `${jsonPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, jsonPath);
  }

  function nextId(table) {
    state.counters[table] = (state.counters[table] || 0) + 1;
    return state.counters[table];
  }

  return {
    driver: 'json',
    close() {
      persist();
    },

    seedDefaults({ defaultSettings, admin }) {
      let dirty = false;
      for (const [k, v] of Object.entries(defaultSettings)) {
        if (!Object.hasOwn(state.settings, k)) {
          state.settings[k] = clone(v);
          dirty = true;
        }
      }
      if (!state.users.some(u => u.role === 'admin')) {
        const ts = nowIso();
        state.users.push({
          id: nextId('users'),
          name: admin.name,
          email: admin.email,
          password_hash: admin.passwordHash,
          role: 'admin',
          status: 'active',
          credit_plan: 'unlimited',
          credit_balance: null,
          plan_credits: null,
          expires_at: null,
          max_devices: 10,
          active_slot_id: null,
          assigned_slot_id: null,
          notes: 'Bootstrap administrator account',
          created_at: ts,
          updated_at: ts
        });
        dirty = true;
      }
      if (dirty) persist();
    },

    getSetting(key, fallback = null) {
      return Object.hasOwn(state.settings, key) ? clone(state.settings[key]) : fallback;
    },

    setSetting(key, value) {
      state.settings[key] = clone(value);
      persist();
    },

    getUserById(id) {
      const u = state.users.find(row => row.id === Number(id));
      return u ? { ...u } : null;
    },

    getUserByEmail(email) {
      const target = String(email || '').trim().toLowerCase();
      const u = state.users.find(row => row.email.toLowerCase() === target);
      return u ? { ...u } : null;
    },

    listUsersWithCounts() {
      const nowMs = Date.now();
      return [...state.users]
        .sort((a, b) => b.id - a.id)
        .map(u => ({
          user: { ...u },
          deviceCount: state.user_devices.filter(d => d.user_id === u.id).length,
          activeSessionCount: state.sessions.filter(s => s.user_id === u.id && s.kind !== 'admin' && Date.parse(s.expires_at) > nowMs).length
        }));
    },

    getUserCounts(userId) {
      const nowMs = Date.now();
      return {
        deviceCount: state.user_devices.filter(d => d.user_id === userId).length,
        activeSessionCount: state.sessions.filter(s => s.user_id === userId && s.kind !== 'admin' && Date.parse(s.expires_at) > nowMs).length
      };
    },

    createUser({ name, email, passwordHash, role, status, creditPlan, creditBalance, planCredits, expiresAt, maxDevices, assignedSlotId, notes, ledgerNote }) {
      const ts = nowIso();
      const user = {
        id: nextId('users'),
        name,
        email: String(email).trim().toLowerCase(),
        password_hash: passwordHash,
        role,
        status,
        credit_plan: creditPlan,
        credit_balance: creditBalance,
        plan_credits: planCredits,
        expires_at: expiresAt,
        max_devices: maxDevices,
        active_slot_id: null,
        assigned_slot_id: assignedSlotId,
        notes,
        created_at: ts,
        updated_at: ts
      };
      state.users.push(user);
      state.credit_ledger.push({
        id: nextId('credit_ledger'),
        user_id: user.id,
        charge_id: null,
        kind: 'plan_assign',
        model: null,
        amount: creditBalance ?? 0,
        balance_after: creditBalance,
        note: ledgerNote,
        created_at: ts
      });
      persist();
      return { ...user };
    },

    updateUser(id, fields, ledgerNote = null) {
      const u = state.users.find(row => row.id === Number(id));
      if (!u) return null;
      const ts = nowIso();
      u.name = fields.name;
      u.email = String(fields.email).trim().toLowerCase();
      u.password_hash = fields.passwordHash;
      u.role = fields.role;
      u.status = fields.status;
      u.credit_plan = fields.creditPlan;
      u.credit_balance = fields.creditBalance;
      u.plan_credits = fields.planCredits;
      u.expires_at = fields.expiresAt;
      u.max_devices = fields.maxDevices;
      u.assigned_slot_id = fields.assignedSlotId;
      u.notes = fields.notes;
      u.updated_at = ts;
      if (ledgerNote) {
        state.credit_ledger.push({
          id: nextId('credit_ledger'),
          user_id: u.id,
          charge_id: null,
          kind: 'plan_assign',
          model: null,
          amount: fields.creditBalance ?? 0,
          balance_after: fields.creditBalance,
          note: ledgerNote,
          created_at: ts
        });
      }
      persist();
      return { ...u };
    },

    deleteUser(id) {
      const uid = Number(id);
      state.users = state.users.filter(u => u.id !== uid);
      state.sessions = state.sessions.filter(s => s.user_id !== uid);
      state.user_devices = state.user_devices.filter(d => d.user_id !== uid);
      state.credit_ledger = state.credit_ledger.filter(l => l.user_id !== uid);
      for (const r of state.expiry_reports) {
        if (r.user_id === uid) r.user_id = null;
      }
      persist();
    },

    setUserActiveSlot(userId, slotId) {
      const u = state.users.find(row => row.id === Number(userId));
      if (u) {
        u.active_slot_id = slotId;
        u.updated_at = nowIso();
        persist();
      }
    },

    updatePasswordById(userId, passwordHash) {
      const u = state.users.find(row => row.id === Number(userId));
      if (u) {
        u.password_hash = passwordHash;
        u.updated_at = nowIso();
        persist();
      }
    },

    resetAdminCredentials({ email, passwordHash, name }) {
      const target = String(email || '').trim().toLowerCase();
      const existing = state.users.find(u => u.email.toLowerCase() === target);
      const ts = nowIso();
      if (existing) {
        existing.password_hash = passwordHash;
        existing.role = 'admin';
        existing.status = 'active';
        existing.updated_at = ts;
        persist();
        return { created: false, email: target };
      }
      state.users.push({
        id: nextId('users'),
        name,
        email: target,
        password_hash: passwordHash,
        role: 'admin',
        status: 'active',
        credit_plan: 'unlimited',
        credit_balance: null,
        plan_credits: null,
        expires_at: null,
        max_devices: 10,
        active_slot_id: null,
        assigned_slot_id: null,
        notes: 'Reset CLI admin',
        created_at: ts,
        updated_at: ts
      });
      persist();
      return { created: true, email: target };
    },

    createSession({ token, userId, kind, deviceId, userAgent, ip, expiresAt }) {
      const ts = nowIso();
      state.sessions.push({
        token,
        user_id: userId,
        kind,
        device_id: deviceId,
        user_agent: userAgent,
        ip,
        created_at: ts,
        last_seen_at: ts,
        expires_at: expiresAt
      });
      persist();
    },

    getSessionUser(token) {
      if (!token) return null;
      const sess = state.sessions.find(s => s.token === token);
      if (!sess) return null;
      if (Date.parse(sess.expires_at) <= Date.now()) {
        state.sessions = state.sessions.filter(s => s.token !== token);
        persist();
        return null;
      }
      const user = state.users.find(u => u.id === sess.user_id);
      if (!user) return null;
      sess.last_seen_at = nowIso();
      persist();
      return {
        ...user,
        session_token: sess.token,
        session_kind: sess.kind,
        session_device_id: sess.device_id,
        session_expires_at: sess.expires_at
      };
    },

    deleteSession(token) {
      state.sessions = state.sessions.filter(s => s.token !== token);
      persist();
    },

    revokeUserSessions(userId) {
      state.sessions = state.sessions.filter(s => !(s.user_id === Number(userId) && s.kind !== 'admin'));
      persist();
    },

    listUserDevices(userId) {
      return state.user_devices
        .filter(d => d.user_id === Number(userId))
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
        .map(d => ({ ...d }));
    },

    listUserSessions(userId) {
      return state.sessions
        .filter(s => s.user_id === Number(userId))
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
        .map(s => ({ ...s }));
    },

    registerUserDevice(user, deviceId, ip = '') {
      const cleanId = String(deviceId || '').trim();
      if (!cleanId) return;
      const existing = state.user_devices.find(d => d.user_id === user.id && d.device_id === cleanId);
      const ts = nowIso();
      if (existing) {
        existing.last_ip = ip;
        existing.last_seen_at = ts;
        persist();
        return;
      }
      const currentCount = state.user_devices.filter(d => d.user_id === user.id).length;
      const maxDevices = Math.max(1, Number(user.max_devices || 1));
      if (currentCount >= maxDevices) {
        throw new HttpError(
          403,
          `Device limit reached (${maxDevices} device${maxDevices === 1 ? '' : 's'} allowed). Ask your admin to reset devices.`
        );
      }
      state.user_devices.push({
        id: nextId('user_devices'),
        user_id: user.id,
        device_id: cleanId,
        last_ip: ip,
        first_seen_at: ts,
        last_seen_at: ts
      });
      persist();
    },

    resetUserDevices(userId, deviceId = null, revokeSessions = false) {
      const uid = Number(userId);
      if (deviceId) {
        state.user_devices = state.user_devices.filter(d => !(d.user_id === uid && d.device_id === String(deviceId)));
      } else {
        state.user_devices = state.user_devices.filter(d => d.user_id !== uid);
      }
      if (revokeSessions) {
        state.sessions = state.sessions.filter(s => !(s.user_id === uid && s.kind !== 'admin'));
      }
      persist();
    },

    listCookieSessionsSummary() {
      return [...state.cookie_sessions]
        .sort((a, b) => a.id - b.id)
        .map(({ cookies_json: _omit, ...rest }) => ({ ...rest }));
    },

    listActiveCookieSlots(assignedSlotId = null) {
      return state.cookie_sessions
        .filter(s => s.status === 'active' && (!assignedSlotId || s.id === Number(assignedSlotId)))
        .sort((a, b) => a.id - b.id)
        .map(s => ({
          id: s.id,
          name: s.name,
          version: s.version,
          cookie_count: s.cookie_count,
          status: s.status,
          earliest_expiry: s.earliest_expiry
        }));
    },

    getCookieSessionById(id) {
      const s = state.cookie_sessions.find(row => row.id === Number(id));
      return s ? { ...s } : null;
    },

    getActiveCookieSessionById(id) {
      const s = state.cookie_sessions.find(row => row.id === Number(id) && row.status === 'active');
      return s ? { ...s } : null;
    },

    createCookieSession({ name, cookiesJson, cookieCount, status, earliestExpiry, notes }) {
      const ts = nowIso();
      const row = {
        id: nextId('cookie_sessions'),
        name,
        cookies_json: cookiesJson,
        cookie_count: cookieCount,
        version: 1,
        status,
        earliest_expiry: earliestExpiry,
        notes,
        last_report_reason: '',
        last_reported_at: null,
        report_count: 0,
        created_at: ts,
        updated_at: ts
      };
      state.cookie_sessions.push(row);
      persist();
      const { cookies_json: _omit, ...summary } = row;
      return summary;
    },

    updateCookieSession(id, { name, cookiesJson, cookieCount, version, status, earliestExpiry, notes, clearReports }) {
      const row = state.cookie_sessions.find(s => s.id === Number(id));
      if (!row) return null;
      row.name = name;
      row.cookies_json = cookiesJson;
      row.cookie_count = cookieCount;
      row.version = version;
      row.status = status;
      row.earliest_expiry = earliestExpiry;
      row.notes = notes;
      if (clearReports) {
        row.last_report_reason = '';
        row.report_count = 0;
      }
      row.updated_at = nowIso();
      persist();
      const { cookies_json: _omit, ...summary } = row;
      return summary;
    },

    deleteCookieSession(id) {
      const sid = Number(id);
      for (const u of state.users) {
        if (u.assigned_slot_id === sid) u.assigned_slot_id = null;
        if (u.active_slot_id === sid) u.active_slot_id = null;
      }
      state.cookie_sessions = state.cookie_sessions.filter(s => s.id !== sid);
      persist();
    },

    recordExpiryReport({ userId, slotKey, version, reason }) {
      const ts = nowIso();
      state.expiry_reports.push({
        id: nextId('expiry_reports'),
        user_id: userId,
        slot_key: slotKey,
        version,
        reason,
        created_at: ts
      });
      const slotId = Number(slotKey);
      let queued = false;
      if (Number.isInteger(slotId) && slotId > 0) {
        const slot = state.cookie_sessions.find(s => s.id === slotId);
        if (slot) {
          slot.last_report_reason = reason;
          slot.last_reported_at = ts;
          slot.report_count = (slot.report_count || 0) + 1;
          queued = Number(slot.version) <= version;
        }
      }
      persist();
      return { queued };
    },

    listExpiryReports(limit = 100) {
      return [...state.expiry_reports]
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map(r => {
          const u = r.user_id ? state.users.find(usr => usr.id === r.user_id) : null;
          return { ...r, user_email: u ? u.email : null };
        });
    },

    clearExpiryReports() {
      state.expiry_reports = [];
      for (const s of state.cookie_sessions) {
        s.report_count = 0;
        s.last_report_reason = '';
      }
      persist();
    },

    listLedger({ kind = '', userId = 0, limit = 100 } = {}) {
      return [...state.credit_ledger]
        .filter(l => (!kind || l.kind === kind) && (!userId || l.user_id === Number(userId)))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map(l => {
          const u = state.users.find(usr => usr.id === l.user_id);
          return { ...l, user_email: u?.email || '', user_name: u?.name || '' };
        });
    },

    listUserLedger(userId, limit = 50) {
      return state.credit_ledger
        .filter(l => l.user_id === Number(userId))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map(l => ({ ...l }));
    },

    chargeCredits({ userId, chargeId, isDownload4k, model, cost, assertEligibleFn }) {
      const existing = state.credit_ledger.find(l => l.charge_id === chargeId);
      const freshUser = state.users.find(u => u.id === Number(userId));
      assertEligibleFn(freshUser);

      if (existing) {
        if (existing.user_id !== freshUser.id) throw new HttpError(409, 'Charge ID conflict.');
        return { duplicate: true, user: { ...freshUser }, deducted: Math.abs(Number(existing.amount || 0)) };
      }

      const ts = nowIso();
      if (freshUser.credit_plan === 'unlimited') {
        state.credit_ledger.push({
          id: nextId('credit_ledger'),
          user_id: freshUser.id,
          charge_id: chargeId,
          kind: isDownload4k ? 'download_4k' : 'generation',
          model,
          amount: 0,
          balance_after: null,
          note: isDownload4k ? '4K download (Unlimited)' : `Video generation (${model}, Unlimited)`,
          created_at: ts
        });
        persist();
        return { duplicate: false, user: { ...freshUser }, deducted: 0 };
      }

      const currentBalance = Number(freshUser.credit_balance ?? 0);
      if (currentBalance < cost) {
        throw new HttpError(402, 'Insufficient Pakflow credits. Please upgrade or top up your account.');
      }
      const newBalance = currentBalance - cost;
      freshUser.credit_balance = newBalance;
      freshUser.updated_at = ts;
      state.credit_ledger.push({
        id: nextId('credit_ledger'),
        user_id: freshUser.id,
        charge_id: chargeId,
        kind: isDownload4k ? 'download_4k' : 'generation',
        model,
        amount: -cost,
        balance_after: newBalance,
        note: isDownload4k ? '4K video download' : `Video generation (${model})`,
        created_at: ts
      });
      persist();
      return { duplicate: false, user: { ...freshUser }, deducted: cost };
    },

    adjustUserCredits({ userId, mode, delta, note, adminEmail }) {
      const user = state.users.find(u => u.id === Number(userId));
      if (!user) throw new HttpError(404, 'User not found.');
      const planInfo = PLAN_DEFAULTS[user.credit_plan] || PLAN_DEFAULTS.credits_45000;
      const ts = nowIso();

      if (mode === 'reset_plan') {
        const nextBal = planInfo.unlimited ? null : planInfo.credits;
        user.credit_balance = nextBal;
        user.plan_credits = nextBal;
        user.updated_at = ts;
        state.credit_ledger.push({
          id: nextId('credit_ledger'),
          user_id: user.id,
          charge_id: null,
          kind: 'plan_assign',
          model: null,
          amount: nextBal ?? 0,
          balance_after: nextBal,
          note: note || `Reset balance to ${planInfo.label} by ${adminEmail}`,
          created_at: ts
        });
      } else {
        if (planInfo.unlimited) {
          throw new HttpError(400, 'User is on Unlimited plan. Switch to a numeric plan first to adjust credits.');
        }
        if (!Number.isInteger(delta) || delta === 0) {
          throw new HttpError(400, 'Credit delta must be a non-zero whole number.');
        }
        const current = Number(user.credit_balance ?? 0);
        const nextBal = Math.max(0, current + delta);
        const actualDelta = nextBal - current;
        user.credit_balance = nextBal;
        user.updated_at = ts;
        state.credit_ledger.push({
          id: nextId('credit_ledger'),
          user_id: user.id,
          charge_id: null,
          kind: 'admin_adjust',
          model: null,
          amount: actualDelta,
          balance_after: nextBal,
          note: note || `Manual adjustment (${actualDelta > 0 ? '+' : ''}${actualDelta}) by ${adminEmail}`,
          created_at: ts
        });
      }
      persist();
      return { ...user };
    },

    getOverviewData() {
      const charges = state.credit_ledger.filter(l => l.kind === 'generation' || l.kind === 'download_4k');
      const totalCreditsSpent = charges.reduce((sum, l) => sum + (l.amount < 0 ? -l.amount : 0), 0);
      return {
        allUsers: state.users.map(u => ({ ...u })),
        slotsStats: {
          total: state.cookie_sessions.length,
          active: state.cookie_sessions.filter(s => s.status === 'active').length
        },
        usageStats: {
          totalCharges: charges.length,
          totalCreditsSpent,
          totalVideos: charges.filter(l => l.kind === 'generation').length,
          total4kDownloads: charges.filter(l => l.kind === 'download_4k').length
        },
        reportsCount: state.expiry_reports.length,
        recentLedger: this.listLedger({ limit: 15 })
      };
    }
  };
}

module.exports = { createJsonStore };
