(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const creditCore = globalThis.FlowCreditsCore;
  const PLAN_NAMES = { credits_25000: '25K Plan', credits_45000: '45K Plan', unlimited: 'Unlimited' };
  const DEFAULT_BACKEND = 'https://flowbyrizi.site';

  // Server/developer wording never reaches the member.
  const TECHNICAL = /cookie|session|inject|slot|payload|declarative|HTTP \d|unreadable|JSON|token|portal returned/i;
  const STATUS = {
    connected: { chip: 'ok', label: 'Connected', text: 'You’re all set. Flow is ready to create.' },
    injecting: { chip: 'wait', label: 'Connecting', text: 'Connecting you to Flow…' },
    linking: { chip: 'wait', label: 'Checking', text: 'Checking your account…' },
    no_sessions: { chip: 'wait', label: 'Preparing', text: 'Your access is being prepared. Please try again in a few minutes.' },
    disconnected: { chip: 'bad', label: 'Signed out', text: 'Sign in to your FlowbyAura account to get started.' },
    error: { chip: 'bad', label: 'Needs attention', text: 'We couldn’t connect you right now. Tap Refresh to try again.' }
  };
  let state = {};
  let stateRevision = 0;
  let creditRevision = 0;
  let liveCredits = false;
  let busy = false;
  let activeChannelLink = 'https://whatsapp.com/channel/0029Vb8vZzRCXC3PTRV59E1p';

  async function send(message) {
    try { return await chrome.runtime.sendMessage(message); }
    catch (error) { return { success: false, error: error.message }; }
  }
  const fmt = n => Number(n || 0).toLocaleString('en-US');
  function friendly(message, fallback) {
    const text = String(message || '').trim();
    return text || fallback;
  }

  // Smooth count-up for the credit balance.
  let shownBalance = null;
  function countTo(el, target) {
    if (!el) return;
    const from = shownBalance ?? Math.max(0, target - Math.min(target, 1500));
    shownBalance = target;
    if (from === target || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.textContent = fmt(target); return; }
    const start = performance.now(), dur = 700;
    const step = now => {
      const t = Math.min(1, (now - start) / dur), eased = 1 - Math.pow(1 - t, 3);
      el.textContent = fmt(Math.round(from + (target - from) * eased));
      if (t < 1 && shownBalance === target) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function renderCredits(result) {
    if (!result?.success) {
      if (state.status === 'connected') {
        if ($('creditBalance')) $('creditBalance').textContent = '—';
        if ($('perVideo')) $('perVideo').textContent = '—';
      }
      return;
    }
    const unlimited = Boolean(result.unlimited);
    document.body.classList.toggle('premium', unlimited);
    if ($('tagline')) $('tagline').textContent = unlimited ? 'Premium member' : 'Premium Google Flow';
    if ($('plansButton')?.firstChild) $('plansButton').firstChild.textContent = unlimited ? 'Manage ' : 'Get more ';
    const balance = $('creditBalance');
    if (balance) {
      if (unlimited) {
        shownBalance = null;
        balance.innerHTML = '<span class="inf">∞</span>Unlimited';
      } else countTo(balance, Number(result.balance) || 0);
    }
    if ($('creditTotal')) $('creditTotal').textContent = unlimited || !result.planCredits ? '' : `/ ${fmt(result.planCredits)}`;
    const pct = unlimited ? 100 : result.planCredits ? Math.max(0, Math.min(100, result.balance / result.planCredits * 100)) : 0;
    if ($('creditMeter')) requestAnimationFrame(() => requestAnimationFrame(() => { $('creditMeter').style.width = `${pct}%`; }));
    const low = !unlimited && pct < 10;
    if ($('creditsCard')) $('creditsCard').classList.toggle('low', low);
    if ($('lowNote')) $('lowNote').classList.toggle('hidden', !low);
    if ($('planBadgeText')) $('planBadgeText').textContent = unlimited ? 'Unlimited' : (PLAN_NAMES[result.plan] || 'Member');
    const model = creditCore.modelById(result.selectedModel);
    const cost = result.modelCosts?.[model.id] ?? model.defaultCost;
    if ($('perVideo')) {
      $('perVideo').textContent = unlimited ? 'Included' : `${fmt(cost)} credits`;
      $('perVideo').title = model.label;
    }
  }

  async function refreshCredits(force = false) {
    const revision = ++creditRevision;
    const result = await send({ type: 'GET_CREDITS', force });
    if (revision === creditRevision) { liveCredits = true; renderCredits(result); }
  }

  function showLoginStatus(msg, type = 'info') {
    const el = $('loginStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = `status-msg ${type}`;
    el.classList.remove('hidden');
  }

  function render(data) {
    stateRevision++;
    state = data || {};
    const status = STATUS[state.status] ? state.status : 'linking';
    const info = STATUS[status];
    const signedOut = status === 'disconnected';
    const working = ['injecting', 'linking'].includes(status) || busy;

    if ($('statusChip')) $('statusChip').className = `chip ${info.chip}`;
    if ($('statusChipText')) $('statusChipText').textContent = info.label;
    if ($('memberView')) $('memberView').classList.toggle('hidden', signedOut);
    if ($('signedOutView')) $('signedOutView').classList.toggle('hidden', !signedOut);

    const note = $('statusText');
    if (note) {
      note.textContent = signedOut ? '' : friendly(state.message, info.text);
      note.classList.toggle('warn', info.chip === 'bad' && !signedOut);
    }

    const email = state.userEmail || '';
    if ($('presence')) $('presence').classList.toggle('on', status === 'connected');
    if (email) {
      if ($('memberName')) $('memberName').textContent = state.userName || email.split('@')[0];
      if ($('memberEmail')) $('memberEmail').textContent = email;
    }
    if (Number.isFinite(state.daysLeft)) {
      if ($('daysLeft')) $('daysLeft').textContent = `${state.daysLeft} day${state.daysLeft === 1 ? '' : 's'} left`;
    }

    // Members see server sessions loaded directly from the database.
    const slots = Array.isArray(state.slots) ? state.slots : [];
    const select = $('slotSelect');
    if (select) {
      if ($('serverRow')) $('serverRow').classList.toggle('hidden', slots.length < 2);
      select.replaceChildren(...slots.map((slot, i) => new Option(slot.name || `Server ${i + 1}`, slot.key)));
      if (slots.length) select.value = state.activeSlot || slots[0].key;
      select.disabled = working;
    }

    if ($('reinjectButton')) {
      $('reinjectButton').disabled = working;
      $('reinjectButton').classList.toggle('busy', working);
      const span = $('reinjectButton').querySelector('span');
      if (span) span.textContent = working ? 'Connecting…' : 'Refresh';
    }
  }

  async function runAction(message, pendingText) {
    if (busy) return;
    busy = true;
    render({ ...state, status: 'injecting', message: pendingText });
    const result = await send(message);
    busy = false;
    render(result?.state || { ...state, status: result?.success ? 'connected' : 'error', message: result?.error || '' });
    refreshCredits(true);
  }

  async function getOrCreateDeviceId() {
    const data = await chrome.storage.local.get('deviceId');
    if (data.deviceId) return data.deviceId;
    const deviceId = `dev_${Math.random().toString(36).substring(2, 11)}_${Date.now().toString(36)}`;
    await chrome.storage.local.set({ deviceId });
    return deviceId;
  }

  // Handle direct sign-in with email & password against backend database
  $('loginForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    const email = $('userEmailInput')?.value.trim();
    const password = $('userPasswordInput')?.value.trim();
    if (!email || !password) {
      showLoginStatus('Please enter your email and password.', 'error');
      return;
    }

    const btn = $('userLoginBtn');
    if (btn) btn.disabled = true;
    showLoginStatus('Connecting to server database…', 'info');

    try {
      const deviceId = await getOrCreateDeviceId();
      const result = await send({ type: 'USER_LOGIN', email, password, deviceId });
      if (!result?.success) {
        showLoginStatus(result?.error || 'Invalid email or password.', 'error');
        if (btn) btn.disabled = false;
        return;
      }

      showLoginStatus('Authenticated! Loading your account…', 'success');

      // Check WhatsApp announcement channel
      const chRes = await send({ type: 'GET_CHANNEL' });
      if (chRes?.success && chRes?.channel?.enabled && chRes?.channel?.link) {
        activeChannelLink = chRes.channel.link;
        if ($('channelTitle') && chRes.channel.title) $('channelTitle').textContent = chRes.channel.title;
        $('channelModal')?.classList.remove('hidden');
      }

      const stRes = await send({ type: 'GET_STATE' });
      render(stRes?.state || {});
      refreshCredits(true);
    } catch (err) {
      showLoginStatus(err.message || 'Sign in error.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Sign out
  $('signOutButton')?.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    const res = await send({ type: 'USER_LOGOUT' });
    busy = false;
    render(res?.state || { status: 'disconnected' });
    showLoginStatus('Signed out successfully.', 'info');
  });

  // WhatsApp channel modal handlers
  $('channelFollowBtn')?.addEventListener('click', () => {
    if (activeChannelLink) chrome.tabs.create({ url: activeChannelLink });
    $('channelModal')?.classList.add('hidden');
  });
  $('channelSkipBtn')?.addEventListener('click', () => {
    $('channelModal')?.classList.add('hidden');
  });

  // Slot selector
  $('slotSelect')?.addEventListener('change', event =>
    runAction({ type: 'SWITCH_SLOT', slot: event.target.value }, 'Switching server…'));

  // Refresh connection
  $('reinjectButton')?.addEventListener('click', () => runAction({ type: 'REINJECT' }, 'Refreshing your connection…'));

  // Open Google Flow
  $('openFlowButton')?.addEventListener('click', () => { chrome.tabs.create({ url: 'https://flow.google.com/' }); window.close(); });

  function showServerStatus(msg, type = 'info') {
    const el = $('serverStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = `status-msg ${type}`;
    el.classList.remove('hidden');
  }

  // Advanced Server Settings
  $('saveServerBtn')?.addEventListener('click', async () => {
    const input = $('serverUrlInput');
    const val = (input?.value || '').trim();
    if (!val) return;
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        showServerStatus('Please enter a valid HTTP/HTTPS server address.', 'error');
        return;
      }
      showServerStatus('Saving server URL…', 'info');
      const res = await send({ type: 'SET_PORTAL_BASE', portalBase: val });
      if (res?.success) {
        showServerStatus('Server URL updated! Sign in with your account.', 'success');
        render(res.syncResult?.state || state);
        refreshCredits(true);
      } else {
        showServerStatus(res?.error || 'Could not connect to that server.', 'error');
      }
    } catch (e) {
      showServerStatus('Invalid URL format: ' + e.message, 'error');
    }
  });

  const openPortal = page => async () => { await send({ type: 'OPEN_PORTAL', page }); window.close(); };
  $('openPortalButton')?.addEventListener('click', openPortal('dashboard'));
  $('plansButton')?.addEventListener('click', openPortal('plans'));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.flowState && !busy) render(changes.flowState.newValue);
    if (['flowState', 'displayModel', 'flowMKCreditUpdate'].some(key => changes[key])) refreshCredits();
  });

  if ($('version')) $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  render({ status: 'linking' });

  // Initialize server URL input
  chrome.storage.local.get(['portalBase', 'veo31ultra_backend_url', 'flowState']).then(saved => {
    const currentUrl = saved.portalBase || saved.veo31ultra_backend_url || DEFAULT_BACKEND;
    if ($('serverUrlInput')) $('serverUrlInput').value = currentUrl;
  }).catch(() => {});

  // Paint the last known state immediately (no network), then refresh.
  Promise.all([chrome.storage.local.get('flowState'), chrome.storage.session.get('creditsCache')]).then(([local, session]) => {
    if (local.flowState && stateRevision === 1) render(local.flowState);
    if (session.creditsCache?.data && !liveCredits) renderCredits(session.creditsCache.data);
  }).catch(() => {});

  const initial = 1;
  send({ type: 'GET_STATE' }).then(result => { if (stateRevision <= initial + 1) render(result?.state || {}); });
  refreshCredits();
})();
