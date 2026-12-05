/**
 * Flow by MK — in-page branding for Google Flow.
 *
 *  - Header: "Google Flow" becomes the Flow by MK logo + name.
 *  - Flow Music / Flow TV / Discord / Instagram / X and the ULTRA badge are hidden;
 *    our own toolbar (MK credits, Plans, Refresh) takes their place.
 *  - The Google avatar is covered by our logo. Clicking it opens the Flow by MK
 *    account card (member's own name/email, plan, credits, costs) instead of
 *    Google's account menu, so the shared account's name and email never show.
 *  - If Google's account menu opens anyway, it is hidden.
 *
 * All our UI lives in one closed shadow root attached to <html>, outside React's
 * tree: Flow's own DOM is only hidden (visibility), never rewritten.
 */
(function () {
  'use strict';
  if (globalThis.__flowByMkBrand) return;
  globalThis.__flowByMkBrand = true;

  const HEADER_MAX_Y = 76;
  const LOGO = chrome.runtime.getURL('logo.png');
  const PLAN_NAMES = { credits_25000: '25K Plan', credits_45000: '45K Plan', unlimited: 'Unlimited Plan' };
  const PLANS = [
    { id: 'credits_25000', title: '25K', sub: '25,000 credits' },
    { id: 'credits_45000', title: '45K', sub: '45,000 credits' },
    { id: 'unlimited', title: 'Unlimited', sub: 'No limit' }
  ];
  const HIDE_TEXT = new Set(['FLOW MUSIC', 'FLOW TV', 'ULTRA']);
  const HIDE_HREF = /discord\.(gg|com)|instagram\.com|twitter\.com|\/\/(www\.)?x\.com|flowmusic\.app|labs\.google\/flow\/tv/i;
  const HIDE_LABEL = /discord|instagram|twitter|^x$|flow music|flow tv/i;
  const GOOGLE_MENU_TEXT = ['SIGN OUT OF ALL ACCOUNTS', 'SWITCH ACCOUNT', 'MANAGE SUBSCRIPTION'];

  let profile = null;
  let cardOpen = false;
  let scheduled = false;
  let host, shadow, brandEl, barEl, avatarEl, cardEl, creditPill;

  const norm = v => String(v || '').replace(/\s+/g, ' ').trim().toUpperCase();
  const fmt = n => Number(n || 0).toLocaleString('en-US');
  const send = msg => chrome.runtime.sendMessage(msg).catch(error => ({ success: false, error: error.message }));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.opacity !== '0';
  }
  function hideOriginal(el) {
    if (el.style.visibility === 'hidden' && el.dataset.mkHidden === '1') return;
    el.dataset.mkHidden = '1';
    el.style.setProperty('visibility', 'hidden', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
  }

  // ── Styles ────────────────────────────────────────────────────────────────
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; font-family: 'Google Sans', 'Inter', 'Segoe UI', Roboto, Arial, sans-serif; }
    .fixed { position: fixed; z-index: 2147483000; }
    .hidden { display: none !important; }

    .brand { display: flex; align-items: center; gap: 10px; height: 40px; user-select: none; }
    .brand img { width: 30px; height: 30px; border-radius: 50%; background: #060609; box-shadow: 0 0 0 2px rgba(225,29,52,.45); }
    .brand b { color: #fff; font-size: 17px; font-weight: 600; letter-spacing: .2px; }
    .brand b span { color: #ff4d5e; }

    .bar { display: flex; align-items: center; gap: 8px; height: 40px; }
    .pill { display: inline-flex; align-items: center; gap: 7px; height: 34px; padding: 0 14px; border-radius: 999px;
      border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #fff; font-size: 13px; font-weight: 500;
      cursor: pointer; white-space: nowrap; transition: background .18s, border-color .18s, transform .18s; }
    .pill:hover { background: rgba(255,255,255,.12); border-color: rgba(255,255,255,.26); transform: translateY(-1px); }
    .pill.credit { border-color: rgba(255,77,94,.45); background: linear-gradient(135deg, rgba(225,29,52,.22), rgba(255,122,89,.12)); }
    .pill.credit:hover { border-color: rgba(255,77,94,.8); }
    .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #ff4d5e; box-shadow: 0 0 10px #ff4d5e; }
    .pill.icon { width: 34px; padding: 0; justify-content: center; font-size: 15px; }
    .pill.icon.spin svg { animation: spin 0.9s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }

    .avatar { width: 34px; height: 34px; border-radius: 50%; border: 0; padding: 0; cursor: pointer; background: #060609;
      box-shadow: 0 0 0 2px rgba(225,29,52,.55); overflow: hidden; transition: box-shadow .18s, transform .18s; }
    .avatar:hover { box-shadow: 0 0 0 3px rgba(255,77,94,.9); transform: scale(1.05); }
    .avatar img { width: 100%; height: 100%; display: block; }

    .card { width: 372px; max-height: calc(100vh - 80px); overflow: auto; border-radius: 24px; padding: 16px;
      background: linear-gradient(180deg, rgba(36,36,40,.98), rgba(24,24,27,.98)); color: #e8e8ea;
      border: 1px solid rgba(255,255,255,.09); box-shadow: 0 24px 60px rgba(0,0,0,.55), 0 0 0 1px rgba(0,0,0,.4);
      backdrop-filter: blur(18px); animation: pop .18s ease-out; transform-origin: top right; scrollbar-width: thin; }
    @keyframes pop { from { opacity: 0; transform: scale(.96) translateY(-6px); } to { opacity: 1; transform: none; } }
    .top { display: flex; align-items: center; justify-content: center; position: relative; height: 40px; }
    .top .wordmark { display: flex; align-items: center; gap: 8px; font-size: 18px; font-weight: 600; color: #fff; }
    .top .wordmark span { color: #ff4d5e; }
    .close { position: absolute; right: 0; top: 0; width: 40px; height: 40px; border-radius: 12px; border: 0; cursor: pointer;
      background: rgba(255,255,255,.08); color: #fff; font-size: 20px; line-height: 1; transition: background .15s; }
    .close:hover { background: rgba(255,255,255,.16); }

    .me { display: flex; align-items: center; gap: 12px; margin: 10px 4px 10px; }
    .me img { width: 46px; height: 46px; border-radius: 50%; background: #060609; box-shadow: 0 0 0 2px rgba(225,29,52,.5); flex: none; }
    .me .who { min-width: 0; flex: 1; }
    .me .name { font-size: 16px; font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .me .mail { font-size: 12.5px; color: #a9a9b0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
    .badge { flex: none; font-size: 11px; font-weight: 600; padding: 4px 9px; border-radius: 999px; color: #ffd7db;
      background: rgba(225,29,52,.18); border: 1px solid rgba(255,77,94,.4); letter-spacing: .3px; }

    .box { border-radius: 18px; padding: 13px 15px; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.07); margin-bottom: 8px; }
    .credits { background: radial-gradient(120% 140% at 100% 0%, rgba(225,29,52,.28), rgba(255,255,255,.04) 60%); border-color: rgba(255,77,94,.25); }
    .label { font-size: 12px; color: #b5b5bc; display: flex; align-items: center; gap: 6px; text-transform: uppercase; letter-spacing: .6px; }
    .big { font-size: 30px; font-weight: 700; color: #fff; margin-top: 6px; letter-spacing: -.5px; }
    .big small { font-size: 13px; font-weight: 500; color: #b5b5bc; letter-spacing: 0; margin-left: 4px; }
    .meter { height: 7px; border-radius: 99px; background: rgba(255,255,255,.1); margin: 12px 0 8px; overflow: hidden; }
    .meter i { display: block; height: 100%; border-radius: 99px; background: linear-gradient(90deg, #e11d34, #ff7a59); transition: width .5s; }
    .row { display: flex; justify-content: space-between; font-size: 12.5px; color: #b5b5bc; }
    .row b { color: #fff; font-weight: 600; }

    .plans { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 10px; }
    .plan { border-radius: 14px; padding: 10px 6px; text-align: center; border: 1px solid rgba(255,255,255,.1); background: rgba(255,255,255,.03); }
    .plan b { display: block; font-size: 14px; color: #fff; }
    .plan span { font-size: 11px; color: #9a9aa2; }
    .plan.on { border-color: #ff4d5e; background: rgba(225,29,52,.16); box-shadow: inset 0 0 0 1px rgba(255,77,94,.4); }
    .plan.on span { color: #ffc2c8; }

    .btn { width: 100%; height: 42px; border-radius: 999px; border: 0; cursor: pointer; font-size: 14.5px; font-weight: 600;
      display: flex; align-items: center; justify-content: center; gap: 8px; transition: filter .15s, background .15s, transform .15s; }
    .btn:hover { transform: translateY(-1px); }
    .btn.primary { background: linear-gradient(135deg, #e11d34, #ff5a4f); color: #fff; box-shadow: 0 8px 22px rgba(225,29,52,.35); margin-top: 12px; }
    .btn.primary:hover { filter: brightness(1.08); }
    .btn.ghost { background: transparent; color: #fff; border: 1px solid rgba(255,255,255,.14); margin-top: 8px; }
    .btn.ghost:hover { background: rgba(255,255,255,.07); }

    .costs { display: grid; grid-template-columns: 1fr auto; row-gap: 6px; font-size: 13px; margin-top: 8px; }
    .costs span { color: #c9c9cf; }
    .costs b { color: #fff; font-weight: 600; text-align: right; }
    .status { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: #b5b5bc; margin: 12px 4px 2px; }
    .status i { width: 8px; height: 8px; border-radius: 50%; background: #9a9aa2; flex: none; }
    .status.ok i { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
    .status.bad i { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
    .foot { text-align: center; font-size: 11.5px; color: #7d7d85; margin-top: 12px; }
    .err { font-size: 12.5px; color: #fbbf24; margin-top: 8px; }

    /* Unlimited = gold Premium theme */
    .pill.credit.premium { border-color: rgba(251,191,36,.55); background: linear-gradient(135deg, rgba(247,197,72,.25), rgba(245,158,11,.12)); color: #ffe7a3; }
    .pill.credit.premium .dot { background: #fbbf24; box-shadow: 0 0 10px #fbbf24; }
    .card.premium .credits { background: radial-gradient(120% 140% at 100% 0%, rgba(245,158,11,.28), rgba(255,255,255,.04) 60%); border-color: rgba(251,191,36,.35); }
    .card.premium .big { background: linear-gradient(135deg, #fff1c1, #f7c548 40%, #f59e0b); -webkit-background-clip: text; background-clip: text; color: transparent; }
    .card.premium .meter i { background: linear-gradient(90deg, #f7c548, #f59e0b, #ffdd8a); }
    .card.premium .badge { color: #1c1305; background: linear-gradient(135deg, #fff1c1, #f7c548 45%, #f59e0b); border-color: transparent; }
    .card.premium .btn.primary { background: linear-gradient(135deg, #fff1c1, #f7c548 40%, #f59e0b); color: #1c1305; box-shadow: 0 8px 22px rgba(245,158,11,.35); }
    .card.premium .plan.on { border-color: #fbbf24; background: rgba(245,158,11,.16); box-shadow: inset 0 0 0 1px rgba(251,191,36,.4); }
    .card.premium .plan.on span { color: #ffe7a3; }
    .card.premium .wordmark span, .card.premium .label svg { color: #fbbf24; }
  `;

  const ICON_REFRESH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
  const ICON_SPARK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4z"/></svg>';

  function buildUi() {
    host = document.createElement('flow-by-mk-ui');
    shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>${CSS}</style>
      <div class="fixed brand hidden" id="brand"><img alt="" src="${LOGO}"><b>Flow<span>byAura</span></b></div>
      <div class="fixed bar hidden" id="bar">
        <button class="pill credit" id="credits" title="Your Aura credits"><i class="dot"></i><span>Aura credits</span></button>
        <button class="pill" id="plans" title="See plans">${ICON_SPARK}<span>Plans</span></button>
        <button class="pill" id="dash" title="Open your dashboard"><span>Dashboard</span></button>
        <button class="pill icon" id="refresh" title="Refresh connection">${ICON_REFRESH}</button>
      </div>
      <button class="fixed avatar hidden" id="avatar" title="FlowbyAura account"><img alt="FlowbyAura" src="${LOGO}"></button>
      <div class="fixed card hidden" id="card" role="dialog" aria-label="FlowbyAura account"></div>`;
    brandEl = shadow.getElementById('brand');
    barEl = shadow.getElementById('bar');
    avatarEl = shadow.getElementById('avatar');
    cardEl = shadow.getElementById('card');
    creditPill = shadow.getElementById('credits');

    const stop = e => { e.stopPropagation(); };
    for (const el of [barEl, avatarEl, cardEl]) {
      for (const type of ['pointerdown', 'mousedown', 'click', 'keydown']) el.addEventListener(type, stop);
    }
    avatarEl.addEventListener('click', () => toggleCard());
    creditPill.addEventListener('click', () => toggleCard(true));
    shadow.getElementById('plans').addEventListener('click', () => send({ type: 'OPEN_PORTAL', page: 'plans' }));
    shadow.getElementById('dash').addEventListener('click', () => send({ type: 'OPEN_PORTAL', page: 'dashboard' }));
    shadow.getElementById('refresh').addEventListener('click', refreshSession);
    document.addEventListener('pointerdown', e => { if (cardOpen && !e.composedPath().includes(host)) toggleCard(false); }, true);
    document.addEventListener('keydown', e => { if (cardOpen && e.key === 'Escape') toggleCard(false); }, true);
    document.documentElement.appendChild(host);
  }

  // ── Data ─────────────────────────────────────────────────────────────────
  async function loadProfile(force = false) {
    const res = await send({ type: 'GET_PROFILE', force: force === true });
    if (res && res.success) profile = res;
    renderPill();
    if (cardOpen) renderCard();
  }

  function renderPill() {
    const c = profile?.credits;
    const label = creditPill.querySelector('span');
    if (!c || c.error) label.textContent = 'Aura credits';
    else label.textContent = c.unlimited ? 'Unlimited' : `${fmt(c.balance)} credits`;
    creditPill.classList.toggle('premium', Boolean(c && !c.error && c.unlimited));
  }

  function renderCard() {
    const p = profile || {};
    const loading = !profile;
    const c = p.credits && !p.credits.error ? p.credits : null;
    const name = loading ? 'Loading…' : (p.userName || (p.userEmail ? p.userEmail.split('@')[0] : 'Member'));
    const planName = c ? (PLAN_NAMES[c.plan] || 'Plan') : '—';
    const pct = c && !c.unlimited && c.planCredits ? Math.max(0, Math.min(100, (c.balance / c.planCredits) * 100)) : 100;
    const costs = c?.modelCosts || {};
    const models = (globalThis.FlowCreditsCore?.MODELS || []).slice().sort((a, b) => (costs[b.id] ?? b.defaultCost) - (costs[a.id] ?? a.defaultCost));
    const ok = p.status === 'connected';
    cardEl.classList.toggle('premium', Boolean(c?.unlimited));
    cardEl.innerHTML = `
      <div class="top">
        <div class="wordmark">Flow<span>byAura</span></div>
        <button class="close" id="x" aria-label="Close">&times;</button>
      </div>
      <div class="me">
        <img alt="" src="${LOGO}">
        <div class="who"><div class="name">${esc(name)}</div><div class="mail">${esc(p.userEmail || (loading ? 'Getting your account…' : 'Sign in to your FlowbyAura account'))}</div></div>
        <span class="badge">${esc(planName)}</span>
      </div>
      <div class="box credits">
        <div class="label">${ICON_SPARK} Aura credits</div>
        <div class="big">${c ? (c.unlimited ? 'Unlimited' : fmt(c.balance)) : '—'}${c && !c.unlimited ? `<small>/ ${fmt(c.planCredits)}</small>` : ''}</div>
        <div class="meter"><i style="width:${pct}%"></i></div>
        <div class="row"><span>Subscription</span><b>${p.daysLeft == null ? '—' : `${p.daysLeft} day${p.daysLeft === 1 ? '' : 's'} left`}</b></div>
        ${p.credits?.error ? `<div class="err">${esc(p.credits.error)}</div>` : ''}
        <button class="btn primary" id="upgrade">${ICON_SPARK} Upgrade plan</button>
      </div>
      <div class="box">
        <div class="label">Plans</div>
        <div class="plans">${PLANS.map(pl => `<div class="plan${c?.plan === pl.id ? ' on' : ''}"><b>${pl.title}</b><span>${c?.plan === pl.id ? 'Current' : pl.sub}</span></div>`).join('')}</div>
      </div>
      <div class="box">
        <div class="label">Credits per video</div>
        <div class="costs">
          ${models.map(m => `<span>${esc(m.label)}</span><b>${fmt(costs[m.id] ?? m.defaultCost)}</b>`).join('')}
          <span>4K download</span><b>${fmt(c?.downloadCosts?.video4k ?? 50)}</b>
        </div>
      </div>
      <button class="btn ghost" id="dash2">Open dashboard</button>
      <button class="btn ghost" id="refresh2">${ICON_REFRESH} Refresh connection</button>
      <div class="status ${ok ? 'ok' : 'bad'}"><i></i><span>${ok ? 'Connected · ready to create' : esc(p.message || 'Connecting…')}</span></div>
      <div class="foot">FlowbyAura · Premium Google Flow access</div>`;
    cardEl.querySelector('#x').addEventListener('click', () => toggleCard(false));
    cardEl.querySelector('#upgrade').addEventListener('click', () => send({ type: 'OPEN_PORTAL', page: 'plans' }));
    cardEl.querySelector('#dash2').addEventListener('click', () => send({ type: 'OPEN_PORTAL', page: 'dashboard' }));
    cardEl.querySelector('#refresh2').addEventListener('click', refreshSession);
  }

  function toggleCard(force) {
    cardOpen = typeof force === 'boolean' ? force : !cardOpen;
    cardEl.classList.toggle('hidden', !cardOpen);
    if (cardOpen) { renderCard(); placeCard(); loadProfile(); }
  }

  async function refreshSession() {
    const btn = shadow.getElementById('refresh');
    if (btn.classList.contains('spin')) return;
    btn.classList.add('spin');
    try { await send({ type: 'REINJECT' }); } finally { btn.classList.remove('spin'); loadProfile(true); }
  }

  // ── Header scan ──────────────────────────────────────────────────────────
  // The top bar is located once (from the Flow home link or account button) and
  // reused, so each scan measures a few dozen nodes instead of the whole page.
  let headerRoot = null;
  function findHeaderRoot() {
    if (headerRoot && headerRoot.isConnected && headerRoot.getBoundingClientRect().top < HEADER_MAX_Y) return headerRoot;
    headerRoot = null;
    const anchor = document.querySelector('a[href="/"], a[aria-label^="Google Account"], [aria-label="Account details"]');
    if (!anchor) return null;
    let el = anchor;
    for (let p = anchor.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const r = p.getBoundingClientRect();
      if (r.top > HEADER_MAX_Y || r.height > 140) break;
      el = p;
      if (r.width >= window.innerWidth * 0.9) break;
    }
    if (el.getBoundingClientRect().width >= window.innerWidth * 0.9) headerRoot = el;
    return headerRoot;
  }

  function headerCandidates() {
    const out = [];
    const root = findHeaderRoot() || document;
    for (const el of root.querySelectorAll('a, button, [role="button"], h1, h2, span, div, img')) {
      if (host && host.contains(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > HEADER_MAX_Y + 4 || r.height <= 0 || r.height > 60) continue;
      out.push({ el, r });
    }
    return out;
  }

  function scan() {
    scheduled = false;
    if (!document.body) return;
    const items = headerCandidates();
    let title = null;
    const hiddenRects = [];
    let avatar = null;
    const rightControls = [];

    for (const { el, r } of items) {
      const text = norm(el.textContent);
      if (!title && el.children.length === 0 && text === 'GOOGLE FLOW' && r.left < window.innerWidth / 2) title = { el, r };
      const clickable = el.matches('a, button, [role="button"]');
      if (!clickable) continue;
      const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();
      if (HIDE_TEXT.has(text) || /FLOW (TV|MUSIC)$/.test(text) || (el.href && HIDE_HREF.test(el.href)) || (label && HIDE_LABEL.test(label))) {
        if (visible(el) || el.dataset.mkHidden === '1') { hideOriginal(el); hiddenRects.push(r); }
        continue;
      }
      // Avatar: right-most small round control in the header.
      if (r.right > window.innerWidth - 110 && r.width <= 52 && r.width >= 20 && (!avatar || r.right > avatar.r.right)) avatar = { el, r };
      if (r.left > window.innerWidth * 0.45 && r.width < 240 && el.dataset.mkHidden !== '1' && visible(el)) rightControls.push({ el, r });
    }

    if (title) {
      hideOriginal(title.el);
      brandEl.classList.remove('hidden');
      brandEl.style.left = `${Math.round(title.r.left)}px`;
      brandEl.style.top = `${Math.round(title.r.top + title.r.height / 2 - 20)}px`;
    } else brandEl.classList.add('hidden');

    if (avatar) {
      hideOriginal(avatar.el);
      avatarEl.classList.remove('hidden');
      const size = 34;
      avatarEl.style.left = `${Math.round(avatar.r.left + avatar.r.width / 2 - size / 2)}px`;
      avatarEl.style.top = `${Math.round(avatar.r.top + avatar.r.height / 2 - size / 2)}px`;
    } else avatarEl.classList.add('hidden');

    // Our toolbar sits just left of Google's remaining right-side controls
    // (help, menu, avatar), i.e. where Flow Music / Flow TV / socials were.
    if (title || avatar) {
      let edge = avatar ? avatar.r.left : window.innerWidth - 16;
      for (const { el, r } of rightControls) {
        if (avatar && (el === avatar.el || el.contains(avatar.el))) { edge = Math.min(edge, r.left); continue; }
        edge = Math.min(edge, r.left);
      }
      const ref = avatar ? avatar.r : (hiddenRects[0] || { top: 16, height: 48 });
      barEl.classList.remove('hidden');
      barEl.style.left = 'auto';
      barEl.style.right = `${Math.round(window.innerWidth - edge + 10)}px`;
      barEl.style.top = `${Math.round(ref.top + ref.height / 2 - 20)}px`;
    } else barEl.classList.add('hidden');

    hideGoogleAccountMenu();
    if (cardOpen) placeCard();
  }

  function placeCard() {
    const a = avatarEl.getBoundingClientRect();
    const top = a.height ? a.bottom + 10 : 64;
    cardEl.style.top = `${Math.round(top)}px`;
    cardEl.style.right = `${Math.max(12, Math.round(window.innerWidth - (a.width ? a.right : window.innerWidth - 16)))}px`;
  }

  // Google's own account menu (shows the shared account's name and email).
  function hideGoogleAccountMenu() {
    for (const el of document.querySelectorAll('button, a, [role="button"], [role="menuitem"]')) {
      const t = norm(el.textContent);
      if (!GOOGLE_MENU_TEXT.includes(t)) continue;
      let box = el.closest('[role="dialog"], [role="menu"], [aria-modal="true"]');
      if (!box) {
        box = el;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const pos = getComputedStyle(p).position;
          box = p;
          if (pos === 'fixed' || pos === 'absolute') break;
        }
      }
      if (box && box !== document.body && box.style.display !== 'none') box.style.setProperty('display', 'none', 'important');
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => requestAnimationFrame(scan), 300);
  }

  function start() {
    buildUi();
    schedule();
    loadProfile();
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', schedule, { passive: true });
    setInterval(schedule, 3000);
    setInterval(loadProfile, 60000);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes.flowState || changes.injectedVersion)) loadProfile();
    });
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
