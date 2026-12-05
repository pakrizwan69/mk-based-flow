(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const PLAN_LABELS = { credits_25000: '25K Plan', credits_45000: '45K Plan', unlimited: 'Unlimited' };

  let currentAdmin = null;
  let currentTab = 'overview';
  let usersCache = [];
  let slotsCache = [];
  let filterTimer = null;

  function esc(val) {
    return String(val ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function fmt(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function toast(msg, type = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toastStack').appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  async function api(path, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...options.headers },
      ...options
    };
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/api/admin/login') {
      showLogin();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!res.ok || data.success === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function showLogin() {
    currentAdmin = null;
    $('appShell').classList.add('hidden');
    $('loginView').classList.remove('hidden');
  }

  function showApp(admin) {
    currentAdmin = admin;
    $('loginView').classList.add('hidden');
    $('appShell').classList.remove('hidden');
    $('adminIdentity').textContent = admin.email;
    $('sidebarOrigin').textContent = location.host;
    $('extensionUrlBox').textContent = location.hostname === 'localhost' || location.hostname === '127.0.0.1'
      ? `https://flowbyrizi.site (Local dev: ${location.origin})`
      : location.origin;
    const localZip = $('downloadCurrentHostZip');
    if (localZip) localZip.href = `/api/admin/extension-zip?server=${encodeURIComponent(location.origin)}`;
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  // Tab switching
  const TAB_META = {
    overview: ['Overview', 'Monitor members, Pakflow credits, and Google Flow sessions.'],
    users: ['Users', 'Create, edit, suspend, and manage member credits and devices.'],
    cookies: ['Cookie Sessions', 'Manage Google Flow shared cookie slots and expiry reports.'],
    ledger: ['Credit Ledger', 'Audit video generations, 4K downloads, and manual adjustments.'],
    settings: ['Settings', 'Configure credit tariffs, proxy, WhatsApp channel, and admin security.']
  };

  async function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll('.nav-item').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    $(`tab-${tab}`).classList.remove('hidden');
    const [title, sub] = TAB_META[tab] || ['Console', ''];
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = sub;

    try {
      if (tab === 'overview') await loadOverview();
      else if (tab === 'users') await loadUsers();
      else if (tab === 'cookies') await loadCookiesAndReports();
      else if (tab === 'ledger') await loadLedger();
      else if (tab === 'settings') await loadSettings();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('[data-goto]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await switchTab(btn.dataset.goto);
      if (btn.dataset.openCreate === '1') openCreateUserModal();
    });
  });

  // Login & Logout
  $('adminLoginForm').addEventListener('submit', async e => {
    e.preventDefault();
    const errEl = $('loginError');
    errEl.classList.add('hidden');
    $('loginSubmitBtn').disabled = true;
    try {
      const res = await api('/api/admin/login', {
        method: 'POST',
        body: { email: $('loginEmail').value.trim(), password: $('loginPassword').value }
      });
      showApp(res.admin);
      await Promise.all([loadOverview(), loadSlotsDropdownCache()]);
      toast('Welcome back!');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      $('loginSubmitBtn').disabled = false;
    }
  });

  $('adminLogoutBtn').addEventListener('click', async () => {
    try { await api('/api/admin/logout', { method: 'POST' }); } catch {}
    showLogin();
  });

  $('globalRefreshBtn').addEventListener('click', () => switchTab(currentTab));
  $('quickAddUserBtn').addEventListener('click', async () => {
    await loadSlotsDropdownCache();
    openCreateUserModal();
  });
  $('copyServerUrlBtn').addEventListener('click', async () => {
    const copyTarget = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
      ? 'https://flowbyrizi.site'
      : location.origin;
    try {
      await navigator.clipboard.writeText(copyTarget);
      toast('Server URL copied: ' + copyTarget);
    } catch {
      toast('Copy failed — copy manually from the box.', 'err');
    }
  });

  async function loadSlotsDropdownCache() {
    try {
      const res = await api('/api/admin/cookies');
      slotsCache = res.sessions || [];
      $('navSlotCount').textContent = String(slotsCache.length);
    } catch {}
  }

  // OVERVIEW
  async function loadOverview() {
    const data = await api('/api/admin/overview');
    const s = data.stats;
    $('navUserCount').textContent = String(s.totalMembers);
    $('navSlotCount').textContent = String(s.totalSlots);

    const kpis = [
      ['Total Members', s.totalMembers, `${s.activeMembers} active · ${s.expiringSoon} expiring ≤3d`],
      ['Suspended / Expired', `${s.suspendedMembers} / ${s.expiredMembers}`, 'Blocked from extension sync'],
      ['Active Cookie Slots', `${s.activeSlots} / ${s.totalSlots}`, `${s.openReports} expiry report(s)`],
      ['Videos / 4K Downloads', `${fmt(s.totalVideos)} / ${fmt(s.total4kDownloads)}`, `${fmt(s.totalCreditsSpent)} Pakflow credits spent`]
    ];
    $('kpiGrid').innerHTML = kpis.map(([label, val, sub]) => `
      <div class="kpi-card">
        <div class="kpi-label">${esc(label)}</div>
        <div class="kpi-value">${esc(val)}</div>
        <div class="kpi-sub">${esc(sub)}</div>
      </div>
    `).join('');

    const act = data.recentLedger || [];
    $('overviewActivity').innerHTML = act.length
      ? act.map(item => {
          const sign = item.amount > 0 ? `+${fmt(item.amount)}` : item.amount < 0 ? fmt(item.amount) : 'Unlimited';
          const cls = item.amount >= 0 ? 'pos' : 'neg';
          return `<div class="activity-row">
            <div><strong>${esc(item.user_email)}</strong><span>${esc(item.note || item.kind)}</span></div>
            <div class="${cls}">${esc(sign)}</div>
          </div>`;
        }).join('')
      : '<div class="empty-state">No activity yet.</div>';
  }

  // USERS
  async function loadUsers() {
    await loadSlotsDropdownCache();
    const params = new URLSearchParams();
    const q = $('userSearchInput').value.trim();
    const st = $('userStatusFilter').value;
    const pl = $('userPlanFilter').value;
    if (q) params.set('q', q);
    if (st) params.set('status', st);
    if (pl) params.set('plan', pl);

    const data = await api('/api/admin/users?' + params.toString());
    usersCache = data.users || [];
    if (!q && !st && !pl) $('navUserCount').textContent = String(usersCache.length);

    const tbody = $('usersTableBody');
    $('usersEmpty').classList.toggle('hidden', usersCache.length > 0);
    tbody.innerHTML = usersCache.map(u => {
      const statusBadge = u.effectiveStatus === 'active'
        ? `<span class="pill ok">Active</span>`
        : (u.effectiveStatus === 'expired' ? `<span class="pill warn">Expired</span>` : `<span class="pill bad">Suspended</span>`);

      const planBadge = u.unlimited
        ? `<span class="pill gold">Unlimited</span>`
        : `<span class="pill plan">${esc(PLAN_LABELS[u.creditPlan] || u.creditPlan)}</span>`;

      const pct = u.unlimited ? 100 : (u.planCredits ? Math.max(0, Math.min(100, (u.balance / u.planCredits) * 100)) : 0);
      const creditCell = u.unlimited
        ? `<div class="credit-cell"><strong>∞ Unlimited</strong></div>`
        : `<div class="credit-cell"><strong>${fmt(u.balance)}</strong> <span class="muted">/ ${fmt(u.planCredits)}</span><div class="mini-bar"><i style="width:${pct}%"></i></div></div>`;

      const expText = !u.expiresAt
        ? 'Lifetime'
        : (u.daysLeftRaw <= 0 ? '<span style="color:var(--bad)">Expired</span>' : `${u.daysLeftRaw}d left`);

      const toggleLabel = u.status === 'active' ? 'Suspend' : 'Activate';

      return `<tr data-id="${u.id}">
        <td class="user-cell">
          <strong>${esc(u.name)}</strong>
          <span>${esc(u.email)}</span>
          ${u.notes ? `<small>${esc(u.notes)}</small>` : ''}
        </td>
        <td>${statusBadge}</td>
        <td>${planBadge}</td>
        <td>${creditCell}</td>
        <td>${expText}<div class="muted" style="font-size:11px">${u.expiresAt ? esc(u.expiresAt.slice(0, 10)) : ''}</div></td>
        <td>${u.deviceCount} / ${u.maxDevices}</td>
        <td>
          <div class="row-actions">
            <button class="btn ghost xs" data-action="edit" data-id="${u.id}">Edit</button>
            <button class="btn ghost xs" data-action="credits" data-id="${u.id}">Credits</button>
            <button class="btn ghost xs" data-action="devices" data-id="${u.id}">Devices</button>
            <button class="btn ghost xs" data-action="toggle-status" data-id="${u.id}">${toggleLabel}</button>
            <button class="btn danger xs" data-action="delete" data-id="${u.id}">Delete</button>
          </div>
        </td>
      </tr>`;
    }).join('');
  }

  $('userSearchInput').addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(loadUsers, 220);
  });
  $('userStatusFilter').addEventListener('change', loadUsers);
  $('userPlanFilter').addEventListener('change', loadUsers);
  $('createUserBtn').addEventListener('click', () => openCreateUserModal());

  function populateSlotSelect(selectedId) {
    const sel = $('umAssignedSlot');
    const opts = ['<option value="">All Active Sessions (Member Choice)</option>'];
    for (const s of slotsCache) {
      opts.push(`<option value="${s.id}">${esc(s.name)} (#${s.id} · ${s.status})</option>`);
    }
    sel.innerHTML = opts.join('');
    sel.value = selectedId ? String(selectedId) : '';
  }

  function openCreateUserModal() {
    $('userModalTitle').textContent = 'Create Member Account';
    $('umUserId').value = '';
    $('umName').value = '';
    $('umEmail').value = '';
    $('umPassword').value = '';
    $('umPassword').required = true;
    $('umPassLabel').textContent = 'Password *';
    $('umStatus').value = 'active';
    $('umPlan').value = 'credits_45000';
    $('umBalance').value = '';
    $('umDays').value = '30';
    $('umMaxDevices').value = '1';
    $('umNotes').value = '';
    $('umExtendWrap').style.display = 'none';
    populateSlotSelect('');
    openModal('userModal');
  }

  function openEditUserModal(user) {
    $('userModalTitle').textContent = `Edit Member — ${user.email}`;
    $('umUserId').value = String(user.id);
    $('umName').value = user.name || '';
    $('umEmail').value = user.email || '';
    $('umPassword').value = '';
    $('umPassword').required = false;
    $('umPassLabel').textContent = 'New Password (leave blank to keep)';
    $('umStatus').value = user.status || 'active';
    $('umPlan').value = user.creditPlan || 'credits_45000';
    $('umBalance').value = user.unlimited ? '' : String(user.balance ?? '');
    $('umDays').value = user.expiresAt ? String(Math.max(0, user.daysLeftRaw ?? 0)) : '0';
    $('umMaxDevices').value = String(user.maxDevices || 1);
    $('umNotes').value = user.notes || '';
    $('umExtendWrap').style.display = 'block';
    populateSlotSelect(user.assignedSlotId);
    openModal('userModal');
  }

  $('umGenPassBtn').addEventListener('click', () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#';
    let out = '';
    const arr = new Uint32Array(12);
    crypto.getRandomValues(arr);
    for (let i = 0; i < arr.length; i++) out += chars[arr[i] % chars.length];
    $('umPassword').value = out;
  });

  document.querySelectorAll('[data-extend]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = $('umUserId').value;
      if (!id) return;
      const days = Number(btn.dataset.extend);
      try {
        await api(`/api/admin/users/${id}`, { method: 'PATCH', body: { extendDays: days } });
        toast(`Extended subscription by +${days} days`);
        closeModal('userModal');
        await loadUsers();
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });

  $('userModalForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('umUserId').value;
    const plan = $('umPlan').value;
    const balRaw = $('umBalance').value.trim();
    const daysRaw = $('umDays').value.trim();

    const payload = {
      name: $('umName').value.trim(),
      email: $('umEmail').value.trim(),
      status: $('umStatus').value,
      creditPlan: plan,
      maxDevices: Number($('umMaxDevices').value || 1),
      assignedSlotId: $('umAssignedSlot').value ? Number($('umAssignedSlot').value) : null,
      notes: $('umNotes').value.trim(),
      daysValid: daysRaw === '' ? 0 : Number(daysRaw)
    };
    if ($('umPassword').value.trim()) payload.password = $('umPassword').value.trim();
    if (plan !== 'unlimited' && balRaw !== '') payload.creditBalance = Number(balRaw);

    try {
      if (id) {
        await api(`/api/admin/users/${id}`, { method: 'PATCH', body: payload });
        toast('User updated.');
      } else {
        await api('/api/admin/users', { method: 'POST', body: payload });
        toast('User created.');
      }
      closeModal('userModal');
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Row Actions Delegation
  $('usersTableBody').addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const user = usersCache.find(u => u.id === id);
    if (!user) return;
    const action = btn.dataset.action;

    if (action === 'edit') {
      openEditUserModal(user);
    } else if (action === 'credits') {
      await openCreditsModal(user);
    } else if (action === 'devices') {
      await openDevicesModal(user);
    } else if (action === 'toggle-status') {
      const next = user.status === 'active' ? 'suspended' : 'active';
      try {
        await api(`/api/admin/users/${id}`, { method: 'PATCH', body: { status: next } });
        toast(`User ${next === 'active' ? 'activated' : 'suspended'}.`);
        await loadUsers();
      } catch (err) {
        toast(err.message, 'err');
      }
    } else if (action === 'delete') {
      if (!confirm(`Delete user "${user.email}"? This removes their sessions and credit ledger permanently.`)) return;
      try {
        await api(`/api/admin/users/${id}`, { method: 'DELETE' });
        toast('User deleted.');
        await loadUsers();
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });

  // Credits Modal
  async function openCreditsModal(user) {
    $('cmUserId').value = String(user.id);
    $('cmDelta').value = '';
    $('cmNote').value = '';
    $('cmUserSummary').innerHTML = `
      <div><strong>${esc(user.name)}</strong> (${esc(user.email)})</div>
      <div><strong>${user.unlimited ? '∞ Unlimited' : `${fmt(user.balance)} / ${fmt(user.planCredits)} credits`}</strong></div>
    `;
    openModal('creditsModal');
    await refreshUserMiniLedger(user.id);
  }

  async function refreshUserMiniLedger(userId) {
    const data = await api(`/api/admin/users/${userId}`);
    const ledger = data.ledger || [];
    $('cmLedgerList').innerHTML = ledger.length
      ? ledger.map(item => {
          const cls = item.amount >= 0 ? 'pos' : 'neg';
          const amt = item.amount > 0 ? `+${fmt(item.amount)}` : fmt(item.amount);
          return `<div class="mini-item">
            <div><strong>${esc(item.note || item.kind)}</strong><div class="muted">${esc(item.created_at.slice(0, 19).replace('T', ' '))}</div></div>
            <div style="text-align:right"><span class="${cls}">${esc(amt)}</span><div class="muted">Bal: ${item.balance_after === null ? '∞' : fmt(item.balance_after)}</div></div>
          </div>`;
        }).join('')
      : '<div class="empty-state">No ledger rows yet.</div>';
  }

  $('creditsAdjustForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = Number($('cmUserId').value);
    const delta = Number($('cmDelta').value);
    if (!Number.isInteger(delta) || delta === 0) {
      toast('Enter a non-zero integer credit adjustment.', 'err');
      return;
    }
    try {
      const res = await api(`/api/admin/users/${id}/adjust-credits`, {
        method: 'POST',
        body: { mode: 'delta', delta, note: $('cmNote').value.trim() }
      });
      toast('Credits updated.');
      await openCreditsModal(res.user);
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('cmResetPlanBtn').addEventListener('click', async () => {
    const id = Number($('cmUserId').value);
    try {
      const res = await api(`/api/admin/users/${id}/adjust-credits`, {
        method: 'POST',
        body: { mode: 'reset_plan', note: $('cmNote').value.trim() }
      });
      toast('Balance reset to plan allowance.');
      await openCreditsModal(res.user);
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Devices Modal
  async function openDevicesModal(user) {
    $('dmUserSummary').dataset.userId = String(user.id);
    const data = await api(`/api/admin/users/${user.id}`);
    const u = data.user;
    $('dmUserSummary').innerHTML = `
      <div><strong>${esc(u.email)}</strong></div>
      <div>Devices: <strong>${u.deviceCount} / ${u.maxDevices}</strong> · Active tokens: <strong>${u.activeSessionCount}</strong></div>
    `;
    const devs = data.devices || [];
    $('dmDeviceList').innerHTML = devs.length
      ? devs.map(d => `<div class="mini-item">
          <div><code>${esc(d.device_id)}</code><div class="muted">IP: ${esc(d.last_ip || '—')} · Last: ${esc(d.last_seen_at.slice(0, 19).replace('T', ' '))}</div></div>
          <button class="btn danger xs" data-unbind-device="${esc(d.device_id)}">Remove</button>
        </div>`).join('')
      : '<div class="empty-state">No devices bound yet.</div>';

    const sess = data.sessions || [];
    $('dmSessionList').innerHTML = sess.length
      ? sess.map(s => `<div class="mini-item">
          <div><strong>${esc(s.kind)}</strong> · <code>${esc(s.tokenPreview)}</code><div class="muted">Device: ${esc(s.device_id || 'web')} · IP: ${esc(s.ip || '—')}</div></div>
          <span class="muted">${esc(s.last_seen_at.slice(0, 16).replace('T', ' '))}</span>
        </div>`).join('')
      : '<div class="empty-state">No active sessions.</div>';

    openModal('devicesModal');
  }

  $('dmDeviceList').addEventListener('click', async e => {
    const btn = e.target.closest('[data-unbind-device]');
    if (!btn) return;
    const userId = Number($('dmUserSummary').dataset.userId);
    try {
      const res = await api(`/api/admin/users/${userId}/reset-devices`, {
        method: 'POST',
        body: { deviceId: btn.dataset.unbindDevice }
      });
      toast('Device removed.');
      await openDevicesModal(res.user);
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('dmResetAllBtn').addEventListener('click', async () => {
    const userId = Number($('dmUserSummary').dataset.userId);
    try {
      const res = await api(`/api/admin/users/${userId}/reset-devices`, { method: 'POST', body: { revokeSessions: false } });
      toast('All bound devices cleared.');
      await openDevicesModal(res.user);
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('dmRevokeAllBtn').addEventListener('click', async () => {
    const userId = Number($('dmUserSummary').dataset.userId);
    try {
      const res = await api(`/api/admin/users/${userId}/revoke-sessions`, { method: 'POST' });
      toast('All member login tokens revoked.');
      await openDevicesModal(res.user);
      await loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // COOKIE SESSIONS
  async function loadCookiesAndReports() {
    const [cookiesRes, reportsRes] = await Promise.all([
      api('/api/admin/cookies'),
      api('/api/admin/reports')
    ]);
    slotsCache = cookiesRes.sessions || [];
    $('navSlotCount').textContent = String(slotsCache.length);

    $('cookieSlotsGrid').innerHTML = slotsCache.length
      ? slotsCache.map(s => {
          const stPill = s.status === 'active'
            ? '<span class="pill ok">Active</span>'
            : (s.status === 'expired' ? '<span class="pill warn">Expired</span>' : '<span class="pill bad">Disabled</span>');
          const expStr = s.earliest_expiry ? new Date(s.earliest_expiry * 1000).toISOString().slice(0, 10) : 'Session';
          return `<div class="slot-card">
            <div class="slot-head">
              <div><strong>#${s.id} · ${esc(s.name)}</strong><div class="muted" style="font-size:11.5px">${esc(s.notes || 'No notes')}</div></div>
              ${stPill}
            </div>
            <div class="slot-meta">
              <div><span>Cookies</span><b>${s.cookie_count}</b></div>
              <div><span>Version</span><b>v${s.version}</b></div>
              <div><span>Earliest Expiry</span><b>${esc(expStr)}</b></div>
              <div><span>Reports</span><b>${s.report_count}</b></div>
            </div>
            ${s.report_count > 0 ? `<div class="slot-alert">⚠ ${esc(s.last_report_reason || 'Users reported session redirect')}</div>` : ''}
            <div class="row-actions">
              <button class="btn ghost xs" data-slot-action="edit" data-id="${s.id}">Edit / Replace Cookies</button>
              <button class="btn ghost xs" data-slot-action="toggle" data-id="${s.id}">${s.status === 'active' ? 'Disable' : 'Activate'}</button>
              <button class="btn danger xs" data-slot-action="delete" data-id="${s.id}">Delete</button>
            </div>
          </div>`;
        }).join('')
      : '<div class="panel empty-state">No cookie sessions yet. Click "+ Add Cookie Session" and paste Google Flow cookies JSON.</div>';

    const reports = reportsRes.reports || [];
    $('reportsEmpty').classList.toggle('hidden', reports.length > 0);
    $('reportsTableBody').innerHTML = reports.map(r => `
      <tr>
        <td>Slot #${esc(r.slot_key)}</td>
        <td>v${esc(r.version)}</td>
        <td>${esc(r.user_email || 'Unknown')}</td>
        <td>${esc(r.reason)}</td>
        <td>${esc(r.created_at.slice(0, 19).replace('T', ' '))}</td>
      </tr>
    `).join('');
  }

  $('createCookieSlotBtn').addEventListener('click', () => {
    $('cookieModalTitle').textContent = 'Add Google Flow Cookie Session';
    $('ckId').value = '';
    $('ckName').value = `Flow Server ${slotsCache.length + 1}`;
    $('ckStatus').value = 'active';
    $('ckJson').value = '';
    $('ckJson').required = true;
    $('ckNotes').value = '';
    $('ckValidationMsg').textContent = 'Paste JSON array exported from Cookie-Editor on flow.google.com / labs.google.';
    openModal('cookieModal');
  });

  $('cookieSlotsGrid').addEventListener('click', async e => {
    const btn = e.target.closest('[data-slot-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const slot = slotsCache.find(s => s.id === id);
    if (!slot) return;
    const act = btn.dataset.slotAction;

    if (act === 'edit') {
      $('cookieModalTitle').textContent = `Edit Slot #${slot.id} — ${slot.name}`;
      $('ckId').value = String(slot.id);
      $('ckName').value = slot.name;
      $('ckStatus').value = slot.status;
      $('ckJson').value = '';
      $('ckJson').required = false;
      $('ckNotes').value = slot.notes || '';
      $('ckValidationMsg').textContent = `Currently holding ${slot.cookie_count} cookies (v${slot.version}). Paste new JSON only if replacing cookies.`;
      openModal('cookieModal');
    } else if (act === 'toggle') {
      const next = slot.status === 'active' ? 'disabled' : 'active';
      await api(`/api/admin/cookies/${id}`, { method: 'PATCH', body: { status: next } });
      toast(`Slot #${id} ${next}.`);
      await loadCookiesAndReports();
    } else if (act === 'delete') {
      if (!confirm(`Delete cookie session "${slot.name}"?`)) return;
      await api(`/api/admin/cookies/${id}`, { method: 'DELETE' });
      toast('Cookie session deleted.');
      await loadCookiesAndReports();
    }
  });

  $('ckValidateBtn').addEventListener('click', async () => {
    const txt = $('ckJson').value.trim();
    if (!txt) {
      $('ckValidationMsg').textContent = 'Paste cookie JSON first.';
      return;
    }
    try {
      const res = await api('/api/admin/cookies/validate', { method: 'POST', body: { cookiesJson: txt } });
      const exp = res.earliestExpiry ? new Date(res.earliestExpiry * 1000).toISOString().slice(0, 10) : 'Session';
      $('ckValidationMsg').textContent = `✓ Valid! ${res.cookieCount} Google cookies ready (${res.skippedNonGoogle} non-Google skipped). Earliest expiry: ${exp}${res.allExpired ? ' — WARNING: All cookies appear expired!' : ''}`;
    } catch (err) {
      $('ckValidationMsg').textContent = '✗ ' + err.message;
    }
  });

  $('cookieModalForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('ckId').value;
    const payload = {
      name: $('ckName').value.trim(),
      status: $('ckStatus').value,
      notes: $('ckNotes').value.trim()
    };
    const jsonTxt = $('ckJson').value.trim();
    if (jsonTxt) payload.cookiesJson = jsonTxt;

    try {
      if (id) {
        await api(`/api/admin/cookies/${id}`, { method: 'PATCH', body: payload });
        toast('Cookie session updated.');
      } else {
        await api('/api/admin/cookies', { method: 'POST', body: payload });
        toast('Cookie session added.');
      }
      closeModal('cookieModal');
      await loadCookiesAndReports();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('clearReportsBtn').addEventListener('click', async () => {
    await api('/api/admin/reports', { method: 'DELETE' });
    toast('Expiry reports cleared.');
    await loadCookiesAndReports();
  });

  // LEDGER
  async function loadLedger() {
    const kind = $('ledgerKindFilter').value;
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    const data = await api('/api/admin/ledger' + qs);
    const rows = data.entries || [];
    $('ledgerEmpty').classList.toggle('hidden', rows.length > 0);
    $('ledgerTableBody').innerHTML = rows.map(r => {
      const cls = r.amount >= 0 ? 'pos' : 'neg';
      const amt = r.amount > 0 ? `+${fmt(r.amount)}` : fmt(r.amount);
      return `<tr>
        <td>#${r.id}</td>
        <td>${esc(r.user_email)}</td>
        <td><span class="pill plan">${esc(r.kind)}</span></td>
        <td>${esc(r.model || '—')}</td>
        <td class="${cls}">${esc(amt)}</td>
        <td>${r.balance_after === null ? '∞' : fmt(r.balance_after)}</td>
        <td><div>${esc(r.note)}</div>${r.charge_id ? `<small class="muted">${esc(r.charge_id.slice(0, 26))}…</small>` : ''}</td>
        <td>${esc(r.created_at.slice(0, 19).replace('T', ' '))}</td>
      </tr>`;
    }).join('');
  }

  $('ledgerKindFilter').addEventListener('change', loadLedger);
  $('reloadLedgerBtn').addEventListener('click', loadLedger);

  // SETTINGS
  async function loadSettings() {
    const data = await api('/api/admin/settings');
    const t = data.tariffs || {};
    $('costOmni').value = t.modelCosts?.omni_flash ?? 12;
    $('costLite').value = t.modelCosts?.veo_lite ?? 4;
    $('costFast').value = t.modelCosts?.veo_fast ?? 10;
    $('costQuality').value = t.modelCosts?.veo_quality ?? 100;
    $('cost4k').value = t.downloadCosts?.video4k ?? 50;

    const p = data.proxy || {};
    $('proxyEnabled').checked = Boolean(p.enabled);
    $('proxyScheme').value = p.scheme || 'PROXY';
    $('proxyHost').value = p.host || '';
    $('proxyPort').value = p.port || 3128;
    $('proxyUser').value = p.username || '';
    $('proxyPass').value = p.password || '';

    const c = data.channel || {};
    $('channelEnabled').checked = Boolean(c.enabled);
    $('channelTitle').value = c.title || '';
    $('channelLink').value = c.link || '';
  }

  $('tariffsForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          tariffs: {
            modelCosts: {
              omni_flash: Number($('costOmni').value),
              veo_lite: Number($('costLite').value),
              veo_fast: Number($('costFast').value),
              veo_quality: Number($('costQuality').value)
            },
            downloadCosts: { video4k: Number($('cost4k').value) }
          }
        }
      });
      toast('Credit tariffs saved.');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('proxyForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          proxy: {
            enabled: $('proxyEnabled').checked,
            scheme: $('proxyScheme').value,
            host: $('proxyHost').value.trim(),
            port: Number($('proxyPort').value || 3128),
            username: $('proxyUser').value.trim(),
            password: $('proxyPass').value.trim()
          }
        }
      });
      toast('Proxy settings saved.');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('channelForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          channel: {
            enabled: $('channelEnabled').checked,
            title: $('channelTitle').value.trim(),
            link: $('channelLink').value.trim()
          }
        }
      });
      toast('WhatsApp channel settings saved.');
    } catch (err) { toast(err.message, 'err'); }
  });

  $('adminPasswordForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          currentAdminPassword: $('curAdminPass').value,
          newAdminPassword: $('newAdminPass').value
        }
      });
      $('curAdminPass').value = '';
      $('newAdminPass').value = '';
      toast('Admin password updated.');
    } catch (err) { toast(err.message, 'err'); }
  });

  // Boot: check active admin session
  (async () => {
    try {
      const me = await api('/api/admin/me');
      showApp(me.admin);
      await Promise.all([loadOverview(), loadSlotsDropdownCache()]);
    } catch {
      showLogin();
    }
  })();
})();
