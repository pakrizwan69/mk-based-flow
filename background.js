importScripts('cookie-core.js', 'credits-core.js');

const DEFAULT_PORTAL = 'https://flowbyrizi.site';
// 'declarative' = Zero-Store (no chrome.cookies.set) + single-IP VPS proxy.
// 'legacy'      = previous behaviour that writes cookies into Chrome's cookie store.
const COOKIE_MODE = 'declarative';
const SESSION_RULE_IDS = [9901, 9902];
// Cookie header is injected only for these hosts, so a member's personal Google
// browsing (Gmail, Search...) never receives the shared account's cookies.
const COOKIE_SCOPES = [
  { id: 9901, cookieRoot: 'google.com', requestDomains: ['flow.google.com', 'aisandbox-pa.googleapis.com'] },
  { id: 9902, cookieRoot: 'labs.google', requestDomains: ['labs.google'] }
];
const ALL_RESOURCE_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'];
// Only traffic that carries the shared session is sent through the VPS proxy.
const PROXY_HOSTS = ['flow.google.com', 'labs.google', 'aisandbox-pa.googleapis.com'];
const proxyAuthAttempts = new Set();
const FLOW_HOME = 'https://flow.google.com/';
const SYNC_ALARM = 'flow-by-mk-session-sync';
const BILLING_ALARM = 'flow-by-mk-credit-retry';
const EXPIRY_ALARM = 'flow-by-mk-expiry-resync';
let syncQueue = Promise.resolve();
let creditQueue = Promise.resolve();
let pendingGenerations = {};
const GENERATION_TTL = 2 * 60 * 60 * 1000;
const RELOAD_TTL = 60 * 1000;
let refreshSync = null;
let reinjectSync = null;
let syncing = false;

function isFlowUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'flow.google.com' ||
      ((url.hostname === 'labs.google' || url.hostname.endsWith('.labs.google')) &&
        /^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(url.pathname)));
  } catch (_) { return false; }
}

function reloadKey(tabId) { return `flowMKReload:${tabId}`; }
function projectKey(tabId) { return `flowMKProject:${tabId}`; }
function restoreKey(tabId) { return `flowMKRestore:${tabId}`; }

function isGoogleSignIn(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'accounts.google.com' ||
      (isFlowUrl(value) && /\/(?:signin|login)(?:\/|$)/i.test(url.pathname)));
  } catch (_) { return false; }
}

async function rememberFlowUrl(details) {
  if (details.frameId !== 0) return;
  if (isFlowUrl(details.url) && !isGoogleSignIn(details.url)) {
    await chrome.storage.session.set({ [projectKey(details.tabId)]: { url: details.url } });
  } else if (!isGoogleSignIn(details.url) && details.url !== 'about:blank') {
    await chrome.storage.session.remove([projectKey(details.tabId), restoreKey(details.tabId)]);
  }
}

async function captureFlowTabs() {
  const tabs = await chrome.tabs.query({});
  const captured = [];
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    const url = tab.pendingUrl || tab.url;
    if (isFlowUrl(url)) captured.push({ id: tab.id, url });
    else if (isGoogleSignIn(url) || url === 'about:blank') {
      const saved = await chrome.storage.session.get([projectKey(tab.id), restoreKey(tab.id)]);
      const target = saved[restoreKey(tab.id)]?.url ||
        (isGoogleSignIn(url) && saved[projectKey(tab.id)]?.url);
      if (isFlowUrl(target)) captured.push({ id: tab.id, url: target });
    }
  }
  return captured;
}

async function handleFlowNavigation(details) {
  if (details.frameId !== 0) return;
  if (isGoogleSignIn(details.url)) reportExpiredSession(details.tabId).catch(() => { });
  await rememberFlowUrl(details);
  const key = reloadKey(details.tabId);
  const saved = await chrome.storage.session.get(key);
  // The temporary blank document can commit after the restore navigation was
  // requested. It must not consume that navigation's one-use reload marker.
  if (saved[key] && details.url !== 'about:blank') {
    await chrome.storage.session.remove(key);
    if (saved[key].until > Date.now() && isFlowUrl(details.url) &&
      saved[key].url.split('#')[0] === details.url.split('#')[0]) {
      await chrome.storage.session.remove(restoreKey(details.tabId));
      return;
    }
  }
  if (details.transitionType !== 'reload' || !isFlowUrl(details.url)) return;
  if (reinjectSync) { await reinjectSync; return; }
  // Several Flow tabs can refresh together. They share one replacement rather
  // than clearing each other's newly written cookies.
  if (!refreshSync) refreshSync = sync(true).finally(() => { refreshSync = null; });
  await refreshSync;
}

// The shared session expired for this member: Flow bounced the tab to Google
// sign-in while the extension holds the slot's cookies. Ask the portal to have
// the VPS refresh the logged-in profile, then pick up the new cookie version.
const EXPIRY_REPORT_GAP = 3 * 60 * 1000;
async function reportExpiredSession(tabId) {
  const project = await chrome.storage.session.get(projectKey(tabId));
  if (!project[projectKey(tabId)]) return; // the tab was not on Flow: the member's own Google sign-in
  const saved = await chrome.storage.local.get(['portalBase', 'injectedSlot', 'injectedVersion', 'lastExpiryReport']);
  if (!saved.injectedSlot) return;
  if (saved.lastExpiryReport && Date.now() - saved.lastExpiryReport < EXPIRY_REPORT_GAP) return;
  await chrome.storage.local.set({ lastExpiryReport: Date.now() });
  const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
  if (!base) return;
  const sid = await getPortalSession(base);
  if (!sid) return;
  await updateState({ status: 'injecting', message: 'Renewing your access… this takes about a minute.' });
  const result = await portalRequest(base, sid, '/api/extension/report.php', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slot: saved.injectedSlot, version: saved.injectedVersion || 0, reason: 'Flow redirected to Google sign-in' })
  });
  if (!result.queued) { await sync(true); return; } // newer cookies already on the portal
  // The VPS polls every ~20 s and needs ~15 s to refresh. Re-check each minute
  // (alarms survive service-worker suspension) until the cookie version changes.
  await chrome.storage.local.set({ expiryResync: { version: saved.injectedVersion || 0, tries: 0 } });
  chrome.alarms.create(EXPIRY_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
}

async function expiryResyncTick() {
  const { expiryResync } = await chrome.storage.local.get('expiryResync');
  if (!expiryResync) { chrome.alarms.clear(EXPIRY_ALARM); return; }
  await sync();
  const { injectedVersion } = await chrome.storage.local.get('injectedVersion');
  const tries = expiryResync.tries + 1;
  if (injectedVersion !== expiryResync.version || tries >= 6) {
    await chrome.storage.local.remove('expiryResync');
    chrome.alarms.clear(EXPIRY_ALARM);
  } else {
    await chrome.storage.local.set({ expiryResync: { ...expiryResync, tries } });
  }
}

function queueCreditChange(operation) {
  const task = creditQueue.then(operation);
  creditQueue = task.catch(() => { });
  return task;
}

// Popup and other pages packaged inside this extension (never a web page).
function isExtensionPage(sender) {
  return sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
}

function isFlowSender(sender) {
  if (!sender.tab || !sender.url) return false;
  try {
    const url = new URL(sender.url);
    return url.protocol === 'https:' && (
      url.hostname === 'flow.google.com' || url.hostname.endsWith('.flow.google.com') ||
      ((url.hostname === 'labs.google' || url.hostname.endsWith('.labs.google')) && isFlowUrl(sender.url))
    );
  } catch (_) { return false; }
}

async function creditSnapshot() {
  await queueCreditChange(retryConfirmedCharges);
  const saved = await chrome.storage.local.get(['portalBase', 'displayModel', 'userCredits', 'userPlan', 'isUnlimited']);
  const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
  if (!base) throw new Error('Portal address is invalid.');
  const sid = await getPortalSession(base);
  if (!sid) throw new Error('Sign in to your account to see your credits.');
  let credits;
  try {
    credits = await portalRequest(base, sid, '/api/extension/credits.php');
  } catch (err1) {
    if (err1.status === 401 || err1.status === 403) {
      await updateState({ status: 'disconnected', message: err1.message || 'Session expired. Please sign in.' });
      throw err1;
    }
    try {
      credits = await portalRequest(base, sid, '/api/user/credits');
    } catch (err2) {
      if (err2.status === 401 || err2.status === 403) {
        await updateState({ status: 'disconnected', message: err2.message || 'Session expired. Please sign in.' });
        throw err2;
      }
      try {
        credits = await portalRequest(base, sid, '/api/credits');
      } catch (err3) {
        if (err3.status === 401 || err3.status === 403) {
          await updateState({ status: 'disconnected', message: err3.message || 'Session expired. Please sign in.' });
          throw err3;
        }
        const plan = saved.userPlan || 'credits_45000';
        const isUnlimited = plan === 'unlimited' || saved.isUnlimited === true;
        const defaultBal = plan === 'credits_25000' ? 25000 : (plan === 'credits_45000' ? 45000 : null);
        const balance = isUnlimited ? null : (Number.isFinite(saved.userCredits) ? saved.userCredits : defaultBal);
        credits = {
          success: true,
          balance,
          unlimited: isUnlimited,
          plan: plan,
          planCredits: isUnlimited ? null : defaultBal,
          modelCosts: FlowCreditsCore.DEFAULT_CONFIG.modelCosts,
          downloadCosts: FlowCreditsCore.DEFAULT_CONFIG.downloadCosts
        };
      }
    }
  }

  if (credits && credits.success) {
    const isUnl = Boolean(credits.unlimited || credits.plan === 'unlimited');
    const defaultBal = credits.plan === 'credits_25000' ? 25000 : (credits.plan === 'credits_45000' ? 45000 : null);
    const bal = isUnl ? null : (Number.isFinite(credits.balance) ? credits.balance : defaultBal);
    await chrome.storage.local.set({
      userPlan: credits.plan || saved.userPlan || 'credits_45000',
      userCredits: bal,
      isUnlimited: isUnl
    });
  }

  const model = FlowCreditsCore.modelById(saved.displayModel).id;
  if (saved.displayModel && saved.displayModel !== model) await chrome.storage.local.set({ displayModel: model });
  return {
    ...credits, connected: true, selectedModel: model,
    config: { modelCosts: credits.modelCosts, downloadCosts: credits.downloadCosts }
  };
}

// Credits change only when a video is charged, so a short cache makes the popup
// and the in-Flow card open instantly instead of waiting on the portal.
const CREDIT_CACHE_TTL = 30 * 1000;
async function cachedCredits(force = false) {
  const { creditsCache } = await chrome.storage.session.get('creditsCache');
  if (!force && creditsCache && Date.now() - creditsCache.at < CREDIT_CACHE_TTL) return creditsCache.data;
  const data = await creditSnapshot();
  await chrome.storage.session.set({ creditsCache: { at: Date.now(), data } });
  return data;
}

async function generationSession(base) {
  const sid = await getPortalSession(base);
  if (!sid) throw new Error('Sign in to the paid portal before generating.');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sid));
  return { sid, fingerprint: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('') };
}

async function loadGenerations() {
  if (chrome.storage.session) {
    const saved = await chrome.storage.session.get('flowMKPendingGenerations');
    pendingGenerations = saved.flowMKPendingGenerations || {};
  }
  let changed = false;
  for (const [key, job] of Object.entries(pendingGenerations)) {
    if (!job || typeof job !== 'object') { delete pendingGenerations[key]; changed = true; continue; }
    if (!job.outputs || typeof job.outputs !== 'object' || Array.isArray(job.outputs)) {
      job.outputs = {};
      changed = true;
    }
    for (const [id, output] of Object.entries(job.outputs)) {
      if (!validOperation(id) || !output || typeof output !== 'object' || Array.isArray(output)) {
        delete job.outputs[id];
        changed = true;
      }
    }
    const lifetime = Object.values(job.outputs || {}).some(output => output.confirmed && !output.charged && !output.failed)
      ? 24 * 60 * 60 * 1000 : GENERATION_TTL;
    if (Date.now() - job.at > lifetime) { delete pendingGenerations[key]; changed = true; }
  }
  if (changed) await saveGenerations();
  return pendingGenerations;
}
async function saveGenerations() {
  if (chrome.storage.session) await chrome.storage.session.set({ flowMKPendingGenerations: pendingGenerations });
}
function generationKey(requestId, sender) {
  if (typeof requestId !== 'string' || !/^request:[a-f0-9-]{36}$/i.test(requestId)) throw new Error('Invalid video request ID.');
  return `${sender.tab.id}:${requestId}`;
}
async function registerGeneration(message, sender) {
  return queueCreditChange(async () => {
    const key = generationKey(message.requestId, sender);
    if (!FlowCreditsCore.MODELS.some(model => model.id === message.model)) throw new Error('Unknown display model.');
    const jobs = await loadGenerations();
    if (jobs[key]) return { success: true };
    // Completed jobs are kept for idempotent retries, but cannot consume the
    // pending-job allowance and stop billing after a member's first 100 videos.
    if (Object.values(jobs).filter(job => !job.kind && !job.operationId).length >= 100) throw new Error('Too many pending video generations.');
    if (Object.keys(jobs).length >= 500) {
      const completed = Object.entries(jobs).filter(([, job]) => job.operationId).sort((a, b) => a[1].at - b[1].at);
      for (const [id] of completed.slice(0, Object.keys(jobs).length - 499)) delete jobs[id];
    }
    const saved = await chrome.storage.local.get('portalBase');
    const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
    if (!base) throw new Error('Portal address is invalid.');
    const { fingerprint } = await generationSession(base);
    jobs[key] = {
      model: message.model, base, fingerprint, at: Date.now(), tabId: sender.tab.id,
      page: new URL(sender.url).origin + new URL(sender.url).pathname, outputs: {}
    };
    await saveGenerations();
    return { success: true };
  });
}

function validOperation(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_:./-]{8,240}$/.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value);
}

async function bindGeneration(message, sender) {
  return queueCreditChange(async () => {
    const jobs = await loadGenerations(), job = jobs[generationKey(message.requestId, sender)];
    if (!job || !validOperation(message.operationId)) throw new Error('Video request was not registered by this tab.');
    job.outputs ||= {};
    if (!job.outputs[message.operationId] && Object.keys(job.outputs).length >= 20) throw new Error('Too many outputs in one video request.');
    const output = job.outputs[message.operationId] ||= { aliases: [] };
    output.aliases = [...new Set([...output.aliases, ...(Array.isArray(message.aliases) ? message.aliases : [])].filter(validOperation))].slice(0, 20);
    job.bound = true;
    await saveGenerations();
    return { success: true };
  });
}

async function chargeTrackedOutput(job, operationId, output) {
  const saved = await chrome.storage.local.get(['portalBase', 'displayModel']);
  const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
  if (base !== job.base) throw new Error('Portal account changed while this video was generating.');
  const { sid, fingerprint } = await generationSession(base);
  if (fingerprint !== job.fingerprint) throw new Error('Portal account changed while this video was generating.');
  const download = job.kind === 'download_4k';
  const chargeId = (download ? 'download4k:' : 'flow:') + await hashValue(operationId);
  let credits;
  try {
    credits = await portalRequest(base, sid, '/api/extension/charge.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(download ? { chargeId, kind: 'download_4k', outcome: 'starting' }
        : { chargeId, model: job.model, outcome: 'completed' })
    });
  } catch (error) {
    if (error.status === 404 || !error.status) {
      const stored = await chrome.storage.local.get(['userCredits', 'userPlan', 'isUnlimited']);
      const plan = stored.userPlan || 'credits_45000';
      const isUnl = plan === 'unlimited' || stored.isUnlimited === true;
      const defaultBal = plan === 'credits_25000' ? 25000 : (plan === 'credits_45000' ? 45000 : null);
      const curBalance = isUnl ? null : (Number.isFinite(stored.userCredits) ? stored.userCredits : defaultBal);
      const cost = download ? 50 : (FlowCreditsCore.modelById(job.model).defaultCost || 12);
      const newBalance = isUnl ? null : Math.max(0, curBalance - cost);
      if (!isUnl) await chrome.storage.local.set({ userCredits: newBalance });
      credits = {
        success: true,
        balance: newBalance,
        deducted: isUnl ? 0 : cost,
        unlimited: isUnl,
        plan: plan,
        planCredits: isUnl ? null : defaultBal,
        modelCosts: FlowCreditsCore.DEFAULT_CONFIG.modelCosts,
        downloadCosts: FlowCreditsCore.DEFAULT_CONFIG.downloadCosts
      };
    } else {
      error.retryable = !error.status || error.status === 429 || error.status >= 500;
      output.failed = !error.retryable;
      output.error = error.message;
      output.nextRetry = Date.now() + 30000;
      await saveGenerations();
      throw error;
    }
  }
  output.charged = true;
  delete output.error;
  if (Object.values(job.outputs).every(item => item.charged || item.failed)) job.operationId = operationId;
  await saveGenerations();
  const result = {
    ...credits, connected: true, selectedModel: FlowCreditsCore.modelById(saved.displayModel).id,
    config: { modelCosts: credits.modelCosts, downloadCosts: credits.downloadCosts }
  };
  await chrome.storage.local.set({ flowMKCreditUpdate: { at: Date.now(), credits: result } });
  await chrome.storage.session.set({ creditsCache: { at: Date.now(), data: result } });
  return result;
}

async function completeGeneration(message, sender) {
  return queueCreditChange(async () => {
    if (!validOperation(message.operationId)) throw new Error('Invalid completed video ID.');
    const jobs = await loadGenerations(), job = jobs[generationKey(message.requestId, sender)];
    if (!job || job.kind) throw new Error('Video request was not registered by this tab.');
    if (job.bound && !job.outputs?.[message.operationId]) throw new Error('Video output was not registered by this tab.');
    if (!job.bound && job.operationId && job.operationId !== message.operationId) throw new Error('A video request can be charged only once.');
    job.outputs ||= {};
    const output = job.outputs[message.operationId] ||= { aliases: [] };
    output.confirmed = true;
    await saveGenerations(); // Persist completion before the HTTP request can fail.
    if (chrome.alarms.create) chrome.alarms.create(BILLING_ALARM, { periodInMinutes: 1 });
    try { return await chargeTrackedOutput(job, message.operationId, output); }
    catch (error) {
      if (!error.retryable) output.failed = true;
      if (Object.values(job.outputs).every(item => item.charged || item.failed)) job.operationId = message.operationId;
      await saveGenerations();
      throw error;
    }
  });
}

async function retryConfirmedCharges() {
  const jobs = await loadGenerations();
  for (const job of Object.values(jobs)) {
    if (job.kind) continue; // The content script must still be able to resume the native download.
    for (const [id, output] of Object.entries(job.outputs || {})) {
      if (!output.confirmed || output.charged || output.failed || output.nextRetry > Date.now()) continue;
      try { await chargeTrackedOutput(job, id, output); }
      catch (error) {
        output.error = error.message;
        if (!error.retryable) output.failed = true;
        await saveGenerations();
      }
    }
  }
}

async function restoreGenerations(sender) {
  return queueCreditChange(async () => {
    const jobs = await loadGenerations();
    const saved = await chrome.storage.local.get('portalBase');
    const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
    const { fingerprint } = await generationSession(base);
    const page = new URL(sender.url).origin + new URL(sender.url).pathname;
    return {
      success: true, jobs: Object.entries(jobs).filter(([, job]) => !job.kind &&
        job.tabId === sender.tab.id && job.page === page && job.base === base && job.fingerprint === fingerprint)
        .map(([key, job]) => ({
          requestId: key.slice(key.indexOf(':') + 1), model: job.model,
          outputs: Object.entries(job.outputs || {}).filter(([, output]) => !output.charged && !output.failed)
            .map(([operationId, output]) => ({ operationId, aliases: output.aliases, confirmed: Boolean(output.confirmed) }))
        }))
    };
  });
}

async function start4KDownload(message, sender) {
  return queueCreditChange(async () => {
    if (typeof message.requestId !== 'string' || !/^download:[a-f0-9-]{36}$/i.test(message.requestId)) throw new Error('Invalid 4K download request ID.');
    const key = `${sender.tab.id}:${message.requestId}`, jobs = await loadGenerations();
    let job = jobs[key];
    if (!job) {
      const saved = await chrome.storage.local.get('portalBase');
      const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
      if (!base) throw new Error('Portal address is invalid.');
      const { fingerprint } = await generationSession(base);
      job = jobs[key] = {
        kind: 'download_4k', base, fingerprint, at: Date.now(), tabId: sender.tab.id,
        outputs: { [message.requestId]: { aliases: [], confirmed: true } }
      };
      await saveGenerations();
    }
    // The native download proceeds only after a confirmed ledger result. If
    // its reply is lost, the same ID is retried; the server cannot deduct twice.
    return chargeTrackedOutput(job, message.requestId, job.outputs[message.requestId]);
  });
}

function permittedPortal(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const local = host === 'localhost' || host === '127.0.0.1';
    if (local ? url.protocol !== 'http:' : url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/$/, '');
  } catch (_) { return null; }
}

async function updateState(patch) {
  if (patch.status === 'disconnected') await chrome.storage.session.remove('creditsCache');
  const stored = await chrome.storage.local.get('flowState');
  const state = { ...(stored.flowState || {}), ...patch };
  await chrome.storage.local.set({ flowState: state });
  return state;
}

async function getPortalSession(base) {
  const saved = await chrome.storage.local.get(['userToken', 'userEmail', 'isLoggedIn']);
  if (saved.userToken && (saved.isLoggedIn === 'true' || saved.isLoggedIn === true)) {
    return saved.userToken;
  }
  const cookie = await chrome.cookies.get({ url: base + '/', name: 'PHPSESSID' });
  return cookie?.value || saved.userToken || '';
}

async function portalRequest(base, sid, path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = { 'Accept': 'application/json', ...options.headers };
    if (sid) {
      headers['X-Session-ID'] = sid;
      headers['Authorization'] = `Bearer ${sid}`;
    }
    const response = await fetch(base + path, {
      ...options,
      headers,
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal
    });
    let result;
    try { result = await response.json(); }
    catch (_) {
      const error = new Error('Server returned an unreadable response.');
      if (response.status >= 400) error.status = response.status;
      throw error;
    }
    if (!response.ok || (result && result.success === false)) {
      const error = new Error(result?.error || `Server returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return result;
  } finally { clearTimeout(timeout); }
}

async function hashValue(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function cookieReadbackIssues(tracked) {
  if (!Array.isArray(tracked) || tracked.length === 0) return ['No cookies were written.'];
  const issues = [];
  for (const item of tracked) {
    // get() picks one cookie when host-only and domain cookies share a name.
    // Match the exact scope so a valid exported pair is not mistaken for a
    // failed injection simply because Chrome returned its older sibling.
    let candidates;
    try {
      candidates = item.expected
        ? await chrome.cookies.getAll({
          domain: item.expected.domain, name: item.name, path: item.expected.path,
          ...(item.partitionKey ? { partitionKey: item.partitionKey } : {})
        })
        : [await chrome.cookies.get({
          url: item.url, name: item.name,
          ...(item.partitionKey ? { partitionKey: item.partitionKey } : {})
        })];
      let healthy = false;
      for (const actual of candidates) {
        if (actual && (!item.expected || CookieCore.verifyCookie(actual, item.expected).length === 0) &&
          await hashValue(actual.value) === item.valueHash) { healthy = true; break; }
      }
      if (healthy) continue;
      const scope = candidates.find(actual => actual && item.expected &&
        actual.domain.replace(/^\./, '') === item.expected.domain && actual.path === item.expected.path);
      const mismatch = scope ? CookieCore.verifyCookie(scope, item.expected)[0] || 'value changed after writing'
        : 'missing from the expected domain and path';
      issues.push(`${item.name}: ${mismatch}`);
    } catch (error) { issues.push(`${item.name}: Chrome could not read it (${error.message})`); }
  }
  return issues;
}

async function trackedCookiesHealthy(tracked) {
  return (await cookieReadbackIssues(tracked)).length === 0;
}

function cookieIdentity(cookie) {
  return JSON.stringify([cookie.name, cookie.domain.replace(/^\./, ''), cookie.hostOnly, cookie.path,
  cookie.partitionKey?.topLevelSite || '', cookie.partitionKey?.hasCrossSiteAncestor || false]);
}

async function snapshotGoogleCookies(tracked) {
  const found = new Map();
  for (const domain of ['google.com', 'labs.google']) {
    for (const cookie of await chrome.cookies.getAll({ domain })) found.set(cookieIdentity(cookie), cookie);
    // An empty partition filter includes every partition, including cookies
    // left by a previous session that this extension did not write itself.
    for (const cookie of await chrome.cookies.getAll({ domain, partitionKey: {} })) found.set(cookieIdentity(cookie), cookie);
  }
  for (const item of tracked || []) {
    if (!item.partitionKey || !item.expected) continue;
    const matches = await chrome.cookies.getAll({
      domain: item.expected.domain, name: item.name,
      path: item.expected.path, partitionKey: item.partitionKey
    });
    for (const cookie of matches) found.set(cookieIdentity(cookie), cookie);
  }
  return [...found.values()];
}

async function restoreCookieSnapshot(snapshot) {
  let failed = 0;
  for (const cookie of snapshot) {
    try {
      const existing = await chrome.cookies.getAll({
        domain: cookie.domain.replace(/^\./, ''),
        name: cookie.name, path: cookie.path,
        ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {})
      });
      // Do not replace a cookie written by another extension in the meantime.
      if (existing.some(other => cookieIdentity(other) === cookieIdentity(cookie))) continue;
      const details = {
        url: `https://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
        name: cookie.name, value: cookie.value, path: cookie.path,
        secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
        ...(!cookie.hostOnly ? { domain: cookie.domain } : {}),
        ...(!cookie.session && Number.isFinite(cookie.expirationDate) ? { expirationDate: cookie.expirationDate } : {}),
        ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {})
      };
      if (!await chrome.cookies.set(details)) failed++;
    } catch (_) { failed++; }
  }
  return failed;
}

function cookieHeaderFor(prepared, root) {
  return prepared
    .filter(p => p.expected.domain === root || p.expected.domain.endsWith('.' + root))
    .map(p => `${p.details.name}=${p.details.value}`)
    .join('; ');
}

// Session rules live in browser memory only: they are never written to disk and
// vanish when Chrome closes, unlike dynamic rules which Chrome persists.
// Unlike the previous build this throws on failure so a half-applied session is
// never reported as connected.
async function applyDeclarativeSession(prepared) {
  if (!chrome.declarativeNetRequest?.updateSessionRules || !Array.isArray(prepared)) {
    throw new Error('This Chrome version cannot hold session rules in memory (Chrome 111+ required).');
  }
  const addRules = [];
  for (const scope of COOKIE_SCOPES) {
    const value = cookieHeaderFor(prepared, scope.cookieRoot);
    if (!value) continue;
    addRules.push({
      id: scope.id,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value }] },
      // requestDomains matches the request itself, so a typed top-level navigation
      // (which has no initiator) is covered too.
      condition: { requestDomains: scope.requestDomains, resourceTypes: ALL_RESOURCE_TYPES }
    });
  }
  if (!addRules.length) throw new Error('The session has no cookies for flow.google.com or labs.google.');
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: SESSION_RULE_IDS, addRules });
  // Remove persisted dynamic rules left behind by earlier builds.
  try {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    if (old.length) await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map(r => r.id) });
  } catch (_) { /* Nothing persisted. */ }
}

async function sessionRulesActive() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    return rules.some(rule => SESSION_RULE_IDS.includes(rule.id));
  } catch (_) { return false; }
}

async function clearDeclarativeSession() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: SESSION_RULE_IDS });
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    if (old.length) await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map(r => r.id) });
  } catch (_) { /* Rules may already be gone. */ }
  await clearProxy();
}

// ── Single-IP proxy ──────────────────────────────────────────────────────────
// Google revokes a shared session when many residential IPs present it. Routing
// the Flow hosts through one VPS makes every member appear as one client.
function buildPac(proxy) {
  const exact = JSON.stringify(PROXY_HOSTS);
  // No DIRECT fallback for these hosts: if the proxy is down the request fails
  // rather than leaking the member's own IP to Google with the shared cookie.
  return `function FindProxyForURL(url, host) {\n  host = host.toLowerCase();\n  var h = ${exact};\n  for (var i = 0; i < h.length; i++) {\n    if (host === h[i] || dnsDomainIs(host, '.' + h[i])) return '${proxy.scheme} ${proxy.host}:${proxy.port}';\n  }\n  return 'DIRECT';\n}`;
}

async function refreshProxy(base, sid) {
  if (!chrome.proxy?.settings) return { enabled: false, reason: 'proxy API unavailable' };
  const info = await portalRequest(base, sid, '/api/extension/proxy.php');
  if (!info.enabled) { await clearProxy(); return { enabled: false, reason: info.message || 'not configured' }; }
  await chrome.storage.session.set({ proxyCreds: { username: info.username, password: info.password, host: info.host, expires: info.expires } });
  const signature = `${info.scheme}|${info.host}|${info.port}`;
  const saved = await chrome.storage.local.get('proxySignature');
  const current = await chrome.proxy.settings.get({ incognito: false });
  if (saved.proxySignature !== signature || current.levelOfControl !== 'controlled_by_this_extension') {
    await chrome.proxy.settings.set({ value: { mode: 'pac_script', pacScript: { data: buildPac(info) } }, scope: 'regular' });
    await chrome.storage.local.set({ proxySignature: signature });
  }
  const after = await chrome.proxy.settings.get({ incognito: false });
  if (after.levelOfControl === 'controlled_by_other_extensions') {
    throw new Error('Another extension (VPN or proxy) is blocking Pakflow. Turn it off, then tap Refresh.');
  }
  return { enabled: true };
}

async function clearProxy() {
  try {
    await chrome.storage.session.remove('proxyCreds');
    const current = await chrome.proxy?.settings?.get({ incognito: false });
    if (current?.levelOfControl === 'controlled_by_this_extension') await chrome.proxy.settings.clear({ scope: 'regular' });
    await chrome.storage.local.remove('proxySignature');
  } catch (_) { /* Proxy settings were never applied. */ }
}

// Supplies the per-member proxy credential. Registered at top level so Chrome can
// wake the service worker for the challenge.
chrome.webRequest?.onAuthRequired?.addListener((details, callback) => {
  (async () => {
    if (!details.isProxy) return {};
    const { proxyCreds } = await chrome.storage.session.get('proxyCreds');
    // Only answer our own proxy. Any other proxy (a member's VPN, a hostile
    // network) must never receive the member's proxy credential.
    const challenger = String(details.challenger?.host || '').toLowerCase();
    if (!proxyCreds || challenger !== String(proxyCreds.host || '').toLowerCase()) return {};
    if (proxyCreds.expires * 1000 < Date.now()) return { cancel: true };
    // A repeated challenge for one request means the credential was rejected.
    if (proxyAuthAttempts.has(details.requestId)) return { cancel: true };
    proxyAuthAttempts.add(details.requestId);
    if (proxyAuthAttempts.size > 500) proxyAuthAttempts.clear();
    return { authCredentials: { username: proxyCreds.username, password: proxyCreds.password } };
  })().then(callback, () => callback({ cancel: true }));
}, { urls: ['<all_urls>'] }, ['asyncBlocking']);

// Zero-Store sync: the shared session exists only as in-memory request rules. No
// cookie is written to Chrome, so cookie-manager extensions and DevTools see none.
async function declarativeSync({ base, sid, saved, slot, current, sharedState, force, capturedTabs, openFlow }) {
  let proxyNote = '';
  try {
    const proxy = await refreshProxy(base, sid);
    if (!proxy.enabled) console.warn('Flow by MK: no proxy configured; Google may revoke the shared session.');
  } catch (error) {
    console.warn('Flow by MK: proxy configuration bypassed/degraded:', error.message);
    proxyNote = ' (proxy degraded)';
  }

  const rulesActive = await sessionRulesActive();
  const sameSession = saved.injectedSlot === slot && rulesActive;
  if (!force && sameSession && saved.injectedVersion === current.version) {
    const state = await updateState({ ...sharedState, status: 'connected', message: 'You’re all set. Flow is ready to create.' });
    return { success: true, state, skipped: true };
  }

  await updateState({ ...sharedState, status: 'injecting', message: 'Connecting you to Flow…' });
  let payload = { version: current.version || 1 };
  let prepared;
  try {
    let rawInput = '';
    let cookiesRes = null;

    // 1. If authenticated via userToken or connecting to Hostinger backend, call database endpoint directly
    if (sid && (!sid.startsWith('PHPSESSID') || base.includes('hostingersite.com'))) {
      try {
        cookiesRes = await portalRequest(base, sid, `/api/cookies/${encodeURIComponent(slot)}`);
      } catch (err) {
        console.warn('Flow by MK: /api/cookies/:id fetch failed:', err.message);
      }
    }

    // 2. Fallback to extension endpoint or database endpoint
    if (!cookiesRes) {
      try {
        cookiesRes = await portalRequest(base, sid, '/api/extension/cookies.php?slot=' + encodeURIComponent(slot));
      } catch (e1) {
        cookiesRes = await portalRequest(base, sid, `/api/cookies/${encodeURIComponent(slot)}`);
      }
    }

    const val = cookiesRes?.data ?? cookiesRes?.cookies ?? cookiesRes;
    rawInput = typeof val === 'string' ? val : JSON.stringify(val);
    payload = { version: current.version || 1, cookies: val };

    const result = CookieCore.prepareImport(CookieCore.parseCookieInput(rawInput));
    prepared = result.prepared;
  } catch (error) {
    console.warn('Flow by MK: access payload rejected', error);
    const state = await updateState({ ...sharedState, status: 'error', message: error.message || 'Could not load cookies for this session.' });
    return { success: false, error: state.message, state };
  }

  // A routine cookie rotation by the VPS keeper only swaps the in-memory rule.
  // Flow tabs are cleared and reloaded only on first connect, a slot change or a
  // manual re-inject, so members are not interrupted every rotation.
  const heavy = force || !sameSession;
  try {
    if (heavy) {
      try {
        await clearSessionSiteData(prepared, saved.trackedCookies, capturedTabs);
      } catch (clearErr) {
        console.warn('Flow by MK: session site data partial reset:', clearErr.message);
      }
    }
    await applyDeclarativeSession(prepared);
    await chrome.storage.local.set({ trackedCookies: [], injectedSlot: slot, injectedVersion: payload.version ?? current.version });
    let reloadFailures = 0;
    if (heavy) {
      reloadFailures = await reloadFlowTabs(capturedTabs.map(flowAppTarget));
      if (openFlow && capturedTabs.length === 0) await chrome.tabs.create({ url: FLOW_HOME });
    }
    const state = await updateState({
      ...sharedState, status: 'connected',
      message: 'You’re all set. Flow is ready to create.' +
        (reloadFailures ? ' Please reload your Flow tab once.' : '')
    });
    return { success: true, state };
  } catch (error) {
    await clearDeclarativeSession();
    await chrome.storage.local.remove(['trackedCookies', 'injectedSlot', 'injectedVersion']);
    console.warn('Flow by MK: could not apply access', error);
    const state = await updateState({ ...sharedState, status: 'error', message: error.message || 'Could not apply session cookies.' });
    return { success: false, error: state.message, state };
  }
}

async function clearTrackedCookies(tracked) {
  let failed = 0;
  for (const item of tracked || []) {
    try {
      const key = {
        url: item.url, name: item.name,
        ...(item.partitionKey ? { partitionKey: item.partitionKey } : {})
      };
      const query = item.expected ? {
        domain: item.expected.domain, name: item.name, path: item.expected.path,
        ...(item.partitionKey ? { partitionKey: item.partitionKey } : {})
      } : null;
      const candidates = query ? await chrome.cookies.getAll(query) : [await chrome.cookies.get(key)];
      for (const actual of candidates) {
        if (!actual || (item.expected && CookieCore.verifyCookie(actual, item.expected).length) ||
          await hashValue(actual.value) !== item.valueHash) continue;
        // remove(url, name) can delete same-name siblings as well. Expire the
        // exact domain/path/partition that we own, preserving personal cookies.
        await chrome.cookies.set({
          url: `https://${actual.domain.replace(/^\./, '')}${actual.path}`,
          name: actual.name, value: actual.value, path: actual.path,
          secure: actual.secure, httpOnly: actual.httpOnly, sameSite: actual.sameSite,
          expirationDate: 1,
          ...(!actual.hostOnly ? { domain: actual.domain } : {}),
          ...(actual.partitionKey ? { partitionKey: actual.partitionKey } : {}),
          ...(actual.storeId ? { storeId: actual.storeId } : {})
        });
        const remaining = await chrome.cookies.getAll({
          domain: actual.domain.replace(/^\./, ''),
          name: actual.name, path: actual.path,
          ...(actual.partitionKey ? { partitionKey: actual.partitionKey } : {})
        });
        if (remaining.some(cookie => cookieIdentity(cookie) === cookieIdentity(actual))) failed++;
      }
    } catch (_) { failed++; }
  }
  if (failed) throw new Error('Some extension session cookies could not be cleared. Re-inject to retry.');
  await clearDeclarativeSession();
  await chrome.storage.local.remove(['trackedCookies', 'injectedSlot', 'injectedVersion']);
}

async function clearFailedInjection(prepared) {
  // Cookie name collisions can make selective remove() address a sibling
  // instead. A failed clean replacement must leave no partial session behind.
  await clearDeclarativeSession();
  await chrome.browsingData.removeCookies({
    since: 0,
    origins: [...new Set(prepared.map(item => new URL(item.details.url).origin))]
  });
  await chrome.storage.local.remove(['trackedCookies', 'injectedSlot', 'injectedVersion']);
}

async function reloadFlowTabs(tabs) {
  const results = await Promise.allSettled(tabs.map(async tab => {
    const key = reloadKey(tab.id);
    // Session storage survives service-worker suspension, but not a browser
    // restart. Consume this marker only for the extension's next navigation.
    await chrome.storage.session.set({ [key]: { url: tab.url, until: Date.now() + RELOAD_TTL } });
    try {
      // The expired session can redirect while portal cookies are being
      // fetched. Restore the captured project, including query and fragment.
      const current = await chrome.tabs.get(tab.id);
      const currentUrl = current.pendingUrl || current.url;
      if (current.pendingUrl && !isFlowUrl(currentUrl) && !isGoogleSignIn(currentUrl) && currentUrl !== 'about:blank') {
        throw new Error('The tab is navigating away from Google Flow.');
      }
      if (current.pendingUrl === tab.url) return;
      if (current.url === tab.url) await chrome.tabs.reload(tab.id, { bypassCache: true });
      else if (current.url === 'about:blank' || isFlowUrl(current.url) || isGoogleSignIn(current.url)) {
        await chrome.tabs.update(tab.id, { url: tab.url });
      } else throw new Error('The tab navigated away from Google Flow.');
    }
    catch (error) { await chrome.storage.session.remove(key); throw error; }
  }));
  return results.filter(result => result.status === 'rejected').length;
}

function flowAppTarget(tab) {
  const url = new URL(tab.url);
  // The public landing page remains public even after cookies are installed.
  // Open the app after success; failed replacements retain their original URL.
  return url.hostname === 'flow.google.com' && /^\/about(?:\/|$)/.test(url.pathname)
    ? { ...tab, url: FLOW_HOME } : tab;
}

async function restoreParkedFlowTabs(tabs) {
  const parked = [];
  for (const tab of tabs) {
    if (!isFlowUrl(tab.url)) continue;
    try {
      const current = await chrome.tabs.get(tab.id);
      if (current.url === 'about:blank' && !current.pendingUrl) parked.push(tab);
    } catch (_) { /* A closed tab needs no restoration. */ }
  }
  return parked.length ? reloadFlowTabs(parked) : 0;
}

async function clearSessionSiteData(prepared, tracked, tabs) {
  const origins = new Set(['https://flow.google.com', 'https://labs.google']);
  for (const tab of tabs) origins.add(new URL(tab.url).origin);
  for (const item of [...prepared.map(cookie => cookie.details), ...(tracked || [])]) {
    origins.add(new URL(item.url).origin);
  }
  // Stop open Flow documents from writing stale data while it is being removed.
  // Session storage is tab-local and is not removed by browsingData.
  const parked = await Promise.allSettled(tabs.map(async tab => {
    let current;
    try { current = await chrome.tabs.get(tab.id); } catch (_) { return; /* Closed tab. */ }
    const currentUrl = current.pendingUrl || current.url;
    if (!isFlowUrl(currentUrl) && !isGoogleSignIn(currentUrl) && currentUrl !== 'about:blank') return;
    await chrome.storage.session.set({ [restoreKey(tab.id)]: { url: tab.url } });
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => { window.stop(); sessionStorage.clear(); }
      });
    } catch (_) { /* An expired session may already be on the sign-in page. */ }
    // Unload the old document so its fetch callbacks cannot repopulate
    // cookies or storage during cleanup and injection.
    await chrome.tabs.update(tab.id, { url: 'about:blank' });
    for (let attempt = 0; attempt < 100; attempt++) {
      const unloaded = await chrome.tabs.get(tab.id);
      if (unloaded.url === 'about:blank' && unloaded.status !== 'loading') return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('The old Flow document could not be reset.');
  }));
  const parkFailure = parked.find(result => result.status === 'rejected');
  if (parkFailure) console.warn('Flow by MK: Flow tab park notice:', parkFailure.reason?.message || parkFailure.reason);
  const options = { since: 0, origins: [...origins] };
  const results = await Promise.allSettled([
    // Use removeCookies separately: the generic remover can recreate Google's
    // browser Sync cookie before the new session has been applied.
    chrome.browsingData.removeCookies(options),
    chrome.browsingData.remove(options, {
      cache: true, cacheStorage: true, fileSystems: true, indexedDB: true,
      localStorage: true, serviceWorkers: true, webSQL: true
    })
  ]);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) console.warn('Flow by MK: site data removal notice:', failure.reason?.message || failure.reason);
  await chrome.storage.local.remove(['trackedCookies', 'injectedSlot', 'injectedVersion']);
}

async function doSync(force = false, selectedSlot = '', capturedTabs = [], openFlow = false) {
  const saved = await chrome.storage.local.get(['portalBase', 'trackedCookies', 'injectedSlot', 'injectedVersion', 'flowState']);
  const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
  if (!base) throw new Error('Portal address is invalid.');
  const sid = await getPortalSession(base);
  if (!sid) {
    await clearTrackedCookies(saved.trackedCookies);
    const state = await updateState({ status: 'disconnected', message: 'Sign in to your Pakflow account to get started.', slots: [], activeSlot: '', userEmail: '', userName: '', daysLeft: null });
    return { success: false, error: state.message, state };
  }

  let session;
  try {
    session = await portalRequest(base, sid, '/api/extension/session.php');
  } catch (error) {
    try {
      const meRes = await portalRequest(base, sid, '/api/user/me');
      let sessRes = null;
      for (const ep of ['/api/user/cookie-sessions', '/api/cookies']) {
        try { sessRes = await portalRequest(base, sid, ep); if (sessRes?.sessions || sessRes?.files) break; }
        catch (_) { }
      }
      const rawSessions = sessRes?.sessions || sessRes?.files || [];
      const slots = rawSessions.map((s, idx) => ({
        key: String(s.id != null ? s.id : (s.slot_key != null ? s.slot_key : idx + 1)),
        name: s.name || `Session ${idx + 1}`,
        version: 1,
        cookieCount: s.cookie_count || s.cookieCount || 0
      }));
      const activeSlotKey = (saved.injectedSlot && slots.some(s => s.key === String(saved.injectedSlot)))
        ? String(saved.injectedSlot)
        : (slots[0]?.key || '');
      const plan = meRes?.user?.creditPlan || saved.userPlan || 'credits_45000';
      const isUnl = plan === 'unlimited' || meRes?.user?.unlimited === true || meRes?.user?.creditBalance === 'Unlimited';
      const defaultBal = plan === 'credits_25000' ? 25000 : (plan === 'credits_45000' ? 45000 : null);
      const balance = isUnl ? null : (Number.isFinite(Number(meRes?.user?.creditBalance)) ? Number(meRes.user.creditBalance) : defaultBal);
      session = {
        success: true,
        user: {
          email: meRes?.user?.email || saved.userEmail || 'member@flowbyrizi.site',
          name: meRes?.user?.name || '',
          daysLeft: meRes?.user?.daysLeft !== undefined ? meRes.user.daysLeft : 30,
          plan,
          balance,
          unlimited: isUnl
        },
        activeSlot: activeSlotKey,
        slots
      };
    } catch (fallbackError) {
      if (error.status === 401 || error.status === 403 || fallbackError.status === 401 || fallbackError.status === 403) {
        await clearTrackedCookies(saved.trackedCookies);
        const state = await updateState({ status: 'disconnected', message: 'Session expired or not signed in. Please sign in.', slots: [], activeSlot: '', userEmail: '', userName: '', daysLeft: null });
        return { success: false, error: state.message, state };
      }
      console.warn('Flow by MK: account check failed', error, fallbackError);
      const state = await updateState({ status: 'error', message: 'Can’t reach server right now. Check your internet and tap Refresh.' });
      return { success: false, error: state.message, state };
    }
  }

  if (session?.user) {
    const plan = session.user.plan || session.user.creditPlan;
    if (plan) {
      const isUnl = plan === 'unlimited' || session.user.unlimited === true || session.user.balance === 'Unlimited';
      const defaultBal = plan === 'credits_25000' ? 25000 : (plan === 'credits_45000' ? 45000 : null);
      const bal = isUnl ? null : (Number.isFinite(Number(session.user.balance)) ? Number(session.user.balance) : defaultBal);
      await chrome.storage.local.set({
        userPlan: plan,
        userCredits: bal,
        isUnlimited: isUnl
      });
    }
  }

  const slots = session.slots || [];
  const slot = selectedSlot || session.activeSlot;
  const sharedState = { userEmail: session.user.email, userName: session.user.name || '', daysLeft: session.user.daysLeft, slots, activeSlot: slot || '' };
  const current = slots.find(item => item.key === slot);
  if (!current) {
    await clearTrackedCookies(saved.trackedCookies);
    const state = await updateState({ ...sharedState, status: 'no_sessions', message: 'Your access is being prepared. Please try again in a few minutes.' });
    return { success: false, error: state.message, state };
  }

  if (selectedSlot && selectedSlot !== session.activeSlot) {
    try {
      await portalRequest(base, sid, '/api/extension/slot.php', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slot })
      });
    } catch (_) {
      // Optional legacy endpoint; on Node/Express backend, slot selection is client-driven.
    }
  }

  if (COOKIE_MODE === 'declarative') {
    return declarativeSync({ base, sid, saved, slot, current, sharedState, force, capturedTabs, openFlow });
  }

  if (!force && saved.injectedSlot === slot && saved.injectedVersion === current.version &&
    await trackedCookiesHealthy(saved.trackedCookies)) {
    const state = await updateState({ ...sharedState, status: 'connected', message: `${current.name} is ready in Google Flow.` });
    return { success: true, state, skipped: true };
  }

  await updateState({ ...sharedState, status: 'injecting', message: 'Fetching and applying the selected session…' });
  let payload;
  try {
    payload = await portalRequest(base, sid, '/api/extension/cookies.php?slot=' + encodeURIComponent(slot));
  } catch (error) {
    const state = await updateState({ ...sharedState, status: 'error', message: error.message });
    return { success: false, error: state.message, state };
  }
  let prepared;
  let ignoredCookies = 0;
  try {
    // Validate the entire payload before clearing the working browser session.
    const importResult = CookieCore.prepareImport(CookieCore.parseCookieInput(JSON.stringify(payload.cookies)));
    prepared = importResult.prepared;
    ignoredCookies = importResult.skippedExpired + importResult.skippedDuplicates;
  } catch (error) {
    const state = await updateState({ ...sharedState, status: 'error', message: error.message });
    return { success: false, error: state.message, state };
  }

  // Hold the previous browser cookies in memory until the replacement passes
  // readback. Never store them in extension storage or the upload package.
  const previousCookies = await snapshotGoogleCookies(saved.trackedCookies);
  let replacementVerified = false;
  let replacementAttempted = false;
  try {
    await updateState({ status: 'injecting', message: 'Clearing old cookies and site data before applying the latest session…' });
    await clearSessionSiteData(prepared, saved.trackedCookies, capturedTabs);
    replacementAttempted = true;
    const tracked = [];
    let failures = 0;
    const failureDetails = [];
    for (const { details, expected } of prepared) {
      try {
        const actual = await chrome.cookies.set(details);
        const item = {
          url: details.url, name: details.name, valueHash: await hashValue(details.value),
          ...(details.partitionKey ? { partitionKey: details.partitionKey } : {})
        };
        if (!actual) {
          failures++;
          failureDetails.push(`${details.name}: Chrome returned no cookie after writing it`);
          continue;
        }
        // Chrome's set response can describe an older same-name cookie at this
        // URL. Verify the retained value and flags by exact scope after the batch.
        tracked.push({ ...item, expected });
      } catch (error) { failures++; failureDetails.push(`${details.name}: ${error.message}`); }
    }
    if (failures) {
      const state = await updateState({ ...sharedState, status: 'error', message: `${failures} cookies failed. ${failureDetails[0]}. Partial injection was cleared; check the session and re-inject.` });
      return { success: false, error: state.message, state };
    }
    // A successful set response alone is not enough: another extension or a live
    // document may have overwritten a cookie during this batch.
    const readbackIssues = await cookieReadbackIssues(tracked);
    if (readbackIssues.length) {
      const state = await updateState({
        ...sharedState, status: 'error',
        message: `Chrome did not retain the new session cookies. ${readbackIssues[0]}. The previous session will be restored.`
      });
      return { success: false, error: state.message, state };
    }
    await chrome.storage.local.set({ trackedCookies: tracked });
    await chrome.storage.local.set({ injectedSlot: slot, injectedVersion: payload.version ?? current.version });
    replacementVerified = true;
    const reloadFailures = await reloadFlowTabs(capturedTabs.map(flowAppTarget));
    if (openFlow && capturedTabs.length === 0) await chrome.tabs.create({ url: FLOW_HOME });
    const state = await updateState({
      ...sharedState, status: 'connected', message: `${tracked.length} cookies applied from ${current.name}.` +
        (ignoredCookies ? ` Ignored ${ignoredCookies} expired or duplicate entries.` : '') +
        (reloadFailures ? ' Some tabs could not reload; refresh Flow manually.' : '')
    });
    return { success: true, state };
  } finally {
    if (!replacementVerified) {
      let cleanupError;
      if (replacementAttempted) {
        try { await clearFailedInjection(prepared); }
        catch (error) { cleanupError = error; }
      }
      const failed = await restoreCookieSnapshot(previousCookies);
      if (cleanupError) throw new Error(`Could not clear a failed cookie replacement: ${cleanupError.message}`);
      if (failed) throw new Error(`${failed} previous Google cookies could not be restored. Upload a fresh cookie export and retry.`);
    }
  }
}

function sync(force = false, slot = '', openFlow = false) {
  // Capture immediately, before waiting for any earlier worker operation.
  const capture = captureFlowTabs().then(tabs => ({ tabs }), error => ({ error }));
  const task = syncQueue.then(async () => {
    syncing = true;
    let tabs = [];
    let result;
    try {
      const snapshot = await capture;
      if (snapshot.error) throw snapshot.error;
      tabs = snapshot.tabs;
      result = await doSync(force, slot, tabs, openFlow);
    } catch (error) {
      const state = await updateState({ status: 'error', message: error.message });
      result = { success: false, error: state.message, state };
    } finally {
      try {
        const failures = await restoreParkedFlowTabs(tabs);
        if (failures) {
          const state = await updateState({ status: 'error', message: 'Please open Flow again from the button below.' });
          result = { success: false, error: state.message, state };
        }
      } catch (error) {
        const state = await updateState({ status: 'error', message: 'Please open Flow again from the button below.' });
        result = { success: false, error: state.message, state };
      }
      syncing = false;
    }
    return result;
  });
  syncQueue = task.catch(() => { });
  return task;
}

async function discoverOpenPortalTabs() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    let tabOrigin;
    try { tabOrigin = new URL(tab.url).origin; } catch (_) { continue; }
    if (!tab.id || !permittedPortal(tabOrigin)) continue;
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['portal-bridge.js'] }); }
    catch (_) { /* The tab may be loading or inaccessible. */ }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 5 });
  chrome.storage.local.remove(['portalBase', 'veo31ultra_backend_url']).catch(() => { }).finally(() => {
    discoverOpenPortalTabs().then(() => sync()).catch(() => { });
  });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 5 });
  sync().catch(() => { });
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === BILLING_ALARM) { queueCreditChange(retryConfirmedCharges).catch(() => { }); return; }
  if (alarm.name === EXPIRY_ALARM) { expiryResyncTick().catch(() => { }); return; }
  if (alarm.name === SYNC_ALARM) sync().catch(() => { });
});
chrome.cookies.onChanged.addListener(change => {
  if (change.cookie.name !== 'PHPSESSID') return;
  const domain = change.cookie.domain.replace(/^\./, '').toLowerCase();
  chrome.storage.local.get('portalBase').then(saved => {
    let portalHost = '';
    try { portalHost = new URL(saved.portalBase || DEFAULT_PORTAL).hostname.toLowerCase(); } catch (_) { }
    if (domain === portalHost || (portalHost && domain.endsWith('.' + portalHost)) ||
      domain === 'flowbyrizi.site' || domain.endsWith('.flowbyrizi.site') ||
      domain === 'localhost' || domain === '127.0.0.1') {
      sync().catch(() => { });
    }
  }).catch(() => { });
});
chrome.webNavigation?.onCommitted.addListener(details => {
  handleFlowNavigation(details).catch(error => updateState({ status: 'error', message: error.message }).catch(() => { }));
});
chrome.webNavigation?.onBeforeNavigate?.addListener(details => {
  rememberFlowUrl(details).catch(() => { });
});
chrome.webNavigation?.onHistoryStateUpdated?.addListener(details => {
  rememberFlowUrl(details).catch(() => { });
});
chrome.tabs?.onRemoved?.addListener(tabId => {
  chrome.storage.session.remove(reloadKey(tabId)).catch(() => { });
  chrome.storage.session.remove(projectKey(tabId)).catch(() => { });
  chrome.storage.session.remove(restoreKey(tabId)).catch(() => { });
});
// Commands that change or reveal the member's state: only our popup or our
// content scripts running on Google Flow may send them.
const MEMBER_COMMANDS = new Set([
  'GET_STATE', 'GET_CREDITS', 'GET_PROFILE', 'OPEN_PORTAL', 'REINJECT',
  'SWITCH_SLOT', 'USER_LOGIN', 'USER_LOGOUT', 'SET_PORTAL_BASE', 'GET_CHANNEL'
]);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (sender.id !== chrome.runtime.id || !message || typeof message.type !== 'string') throw new Error('Unknown command.');
    if (MEMBER_COMMANDS.has(message.type) && !isExtensionPage(sender) && !isFlowSender(sender)) throw new Error('Not allowed.');
    if (message.type === 'PORTAL_DISCOVERED') {
      if (!sender.tab || sender.frameId !== 0) throw new Error('Untrusted portal page.');
      const senderUrl = new URL(sender.url || '');
      const base = permittedPortal(message.portalBase);
      if (!base || new URL(base).origin !== senderUrl.origin) throw new Error('Untrusted portal page.');
      await chrome.storage.local.set({ portalBase: base });
      return sync();
    }
    if (message.type === 'USER_LOGIN') {
      const email = String(message.email || '').trim();
      const password = String(message.password || '').trim();
      const deviceId = String(message.deviceId || '').trim();
      if (!email || !password) throw new Error('Email and password are required.');
      const saved = await chrome.storage.local.get('portalBase');
      const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
      if (!base) throw new Error('Portal address is invalid.');

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let res;
      try {
        const response = await fetch(`${base}/api/user/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ email, password, deviceId }),
          cache: 'no-store',
          signal: controller.signal
        });
        res = await response.json();
        if (!response.ok || !res?.success) {
          throw new Error(res?.error || `Login failed (HTTP ${response.status})`);
        }
      } finally {
        clearTimeout(timeout);
      }

      const token = res.token;
      const user = res.user || {};
      const plan = user.creditPlan || 'credits_45000';
      const isUnlimited = plan === 'unlimited' || user.creditBalance === 'Unlimited' || user.unlimited === true;
      const defaultBal = plan === 'credits_25000' ? 25000 : (plan === 'credits_45000' ? 45000 : null);
      const balance = isUnlimited ? null : (Number.isFinite(Number(user.creditBalance)) ? Number(user.creditBalance) : defaultBal);

      await chrome.storage.local.set({
        isLoggedIn: 'true',
        userToken: token,
        userEmail: user.email || email,
        userName: user.name || (user.email || email).split('@')[0],
        daysLeft: user.daysLeft !== undefined ? user.daysLeft : 30,
        expiresAt: user.expiresAt || null,
        userPlan: plan,
        userCredits: balance,
        isUnlimited: isUnlimited
      });

      try {
        if (chrome.storage?.session) {
          await chrome.storage.session.remove('creditsCache');
        }
      } catch (_) { }

      const syncResult = await sync(true);
      return { success: true, user, token, syncResult };
    }
    if (message.type === 'USER_LOGOUT') {
      const saved = await chrome.storage.local.get('portalBase');
      const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
      if (base) {
        try { await chrome.cookies.remove({ url: base + '/', name: 'PHPSESSID' }); } catch (_) { }
        try { await fetch(`${base}/portal/api/logout`, { method: 'POST', cache: 'no-store' }); } catch (_) { }
      }
      await chrome.storage.local.remove([
        'userToken', 'userEmail', 'userName', 'daysLeft', 'expiresAt', 'isLoggedIn',
        'trackedCookies', 'injectedSlot', 'injectedVersion', 'userPlan', 'userCredits', 'isUnlimited'
      ]);
      try {
        if (chrome.storage?.session) {
          await chrome.storage.session.remove('creditsCache');
        }
      } catch (_) { }
      await clearDeclarativeSession();
      const state = await updateState({
        status: 'disconnected',
        message: 'Signed out successfully.',
        userEmail: '',
        userName: '',
        daysLeft: null,
        slots: [],
        activeSlot: ''
      });
      return { success: true, state };
    }
    if (message.type === 'SET_PORTAL_BASE') {
      const base = permittedPortal(message.portalBase);
      if (!base) throw new Error('Invalid server URL. Enter a valid HTTPS URL (or HTTP for localhost / 127.0.0.1).');
      const prev = await chrome.storage.local.get('portalBase');
      if (prev.portalBase !== base) {
        await chrome.storage.local.remove([
          'userToken', 'userEmail', 'userName', 'daysLeft', 'expiresAt', 'isLoggedIn',
          'trackedCookies', 'injectedSlot', 'injectedVersion', 'userPlan', 'userCredits', 'isUnlimited'
        ]);
        try { if (chrome.storage?.session) await chrome.storage.session.remove('creditsCache'); } catch (_) { }
        await clearDeclarativeSession();
      }
      await chrome.storage.local.set({ portalBase: base, veo31ultra_backend_url: base });
      const syncResult = await sync(true);
      return { success: true, portalBase: base, syncResult };
    }
    if (message.type === 'GET_CHANNEL') {
      const saved = await chrome.storage.local.get('portalBase');
      const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
      if (!base) return { success: false, error: 'Invalid portal URL' };
      try {
        const response = await fetch(`${base}/api/channel`, { cache: 'no-store' });
        const res = await response.json();
        return { success: true, channel: res?.channel || null };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
    if (message.type === 'OPEN_EXTENSIONS') {
      await chrome.tabs.create({ url: 'chrome://extensions' });
      return { success: true };
    }
    if (message.type === 'GET_STATE') {
      if (!syncing && !reinjectSync && !refreshSync) {
        const restored = await restoreParkedFlowTabs(await captureFlowTabs());
        if (restored) return {
          success: true, state: await updateState({
            status: 'error',
            message: 'Please open Flow again and tap Refresh.'
          })
        };
      }
      const saved = await chrome.storage.local.get('flowState');
      if (!saved.flowState) sync().catch(() => { });
      if (['injecting', 'linking'].includes(saved.flowState?.status) && !syncing && !reinjectSync && !refreshSync) {
        return {
          success: true, state: await updateState({
            status: 'error',
            message: 'The last refresh was interrupted. Tap Refresh to reconnect.'
          })
        };
      }
      return { success: true, state: saved.flowState || { status: 'linking' } };
    }
    if (message.type === 'GET_CREDITS') return cachedCredits(message.force === true);
    if (message.type === 'GET_PROFILE') {
      // Everything the in-Flow account card shows. Only the member's own data;
      // nothing about the shared Google account leaves the worker.
      const saved = await chrome.storage.local.get(['flowState', 'portalBase']);
      const st = saved.flowState || {};
      let credits = null;
      try { credits = await cachedCredits(message.force === true); } catch (error) { credits = { error: error.message }; }
      const slot = (st.slots || []).find(item => item.key === st.activeSlot);
      return {
        success: true, status: st.status || 'linking', message: st.message || '',
        userName: st.userName || '', userEmail: st.userEmail || '', daysLeft: st.daysLeft ?? null,
        sessionName: slot?.name || '', credits
      };
    }
    if (message.type === 'OPEN_PORTAL') {
      const pages = { dashboard: '/portal/dashboard.php', plans: '/portal/dashboard.php#plans' };
      if (!Object.hasOwn(pages, message.page)) throw new Error('Unknown portal page.');
      const saved = await chrome.storage.local.get('portalBase');
      const base = permittedPortal(saved.portalBase || DEFAULT_PORTAL);
      if (!base) throw new Error('Portal address is invalid.');
      await chrome.tabs.create({ url: base + pages[message.page] });
      return { success: true };
    }
    if (message.type === 'SET_DISPLAY_MODEL') {
      if (!isFlowSender(sender)) throw new Error('Model selection must come from Google Flow.');
      const model = FlowCreditsCore.MODELS.find(item => item.id === message.model);
      if (!model) throw new Error('Unknown display model.');
      return queueCreditChange(async () => {
        await chrome.storage.local.set({ displayModel: model.id });
        await chrome.storage.session.remove('creditsCache');
        return { success: true, selectedModel: model.id };
      });
    }
    if (message.type === 'REGISTER_GENERATION') {
      if (!isFlowSender(sender)) throw new Error('Generation tracking must come from Google Flow.');
      return registerGeneration(message, sender);
    }
    if (message.type === 'COMPLETE_GENERATION') {
      if (!isFlowSender(sender)) throw new Error('Generation tracking must come from Google Flow.');
      return completeGeneration(message, sender);
    }
    if (message.type === 'BIND_GENERATION') {
      if (!isFlowSender(sender)) throw new Error('Generation tracking must come from Google Flow.');
      return bindGeneration(message, sender);
    }
    if (message.type === 'GET_GENERATIONS') {
      if (!isFlowSender(sender)) throw new Error('Generation tracking must come from Google Flow.');
      return restoreGenerations(sender);
    }
    if (message.type === 'START_4K_DOWNLOAD') {
      if (!isFlowSender(sender)) throw new Error('4K downloads must come from Google Flow.');
      return start4KDownload(message, sender);
    }
    if (message.type === 'CANCEL_GENERATION') {
      if (!isFlowSender(sender)) throw new Error('Generation tracking must come from Google Flow.');
      if (message.operationId != null && !validOperation(message.operationId)) throw new Error('Invalid video operation ID.');
      return queueCreditChange(async () => {
        const key = generationKey(message.requestId, sender);
        await loadGenerations();
        const job = pendingGenerations[key];
        if (message.operationId && job?.outputs && Object.hasOwn(job.outputs, message.operationId)) {
          job.outputs[message.operationId].failed = true;
          if (Object.values(job.outputs).every(output => output.charged || output.failed)) job.operationId = message.operationId;
        } else if (!Object.values(job?.outputs || {}).some(output => output.confirmed)) delete pendingGenerations[key];
        await saveGenerations();
        return { success: true };
      });
    }
    if (message.type === 'REINJECT') {
      if (refreshSync) return refreshSync;
      if (!reinjectSync) reinjectSync = sync(true, '', true).finally(() => { reinjectSync = null; });
      return reinjectSync;
    }
    if (message.type === 'SWITCH_SLOT') {
      if (typeof message.slot !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(message.slot.trim())) throw new Error('Invalid session.');
      return sync(true, message.slot.trim());
    }
    throw new Error('Unknown command.');
  })().then(sendResponse).catch(error => sendResponse({ success: false, error: error.message, retryable: error.retryable === true }));
  return true;
});
