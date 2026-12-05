// Shows the portal's server-side MK credit ledger. Google Flow's own quota is separate.
(() => {
  "use strict";
  const host = location.hostname.toLowerCase();
  if (host !== "flow.google.com" && !host.endsWith(".flow.google.com") &&
      host !== "labs.google" && !host.endsWith(".labs.google")) return;
  if ((host === "labs.google" || host.endsWith(".labs.google")) &&
      !/^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(location.pathname)) return;

  const core = globalThis.FlowCreditsCore;
  if (!core) return;
  const WIDGET_ID = "flowbymk-local-credits";
  let snapshot = null;
  let refreshPending = false;
  let refreshTask = null;
  let refreshAgain = false;
  let snapshotRevision = 0;
  let stopped = false;
  let billingError = "";
  const pendingVideos = new Map();
  const completedCharges = new Set();
  const pendingDownloads = new Map();
  const replayDownloads = new WeakSet();
  const recentDownloads = new WeakMap();
  let restoredJobs = [];
  let selectedOverride = null;
  const initialModel = chrome.storage.local?.get('displayModel').then(saved => core.modelById(saved.displayModel).id)
    .catch(() => 'omni_flash') || Promise.resolve('omni_flash');
  const CHANNEL = "flowbymk-video-generation-v1";

  function ensureWidget() {
    if (!document.body) return null;
    let widget = document.getElementById(WIDGET_ID);
    if (widget) {
      widget.style.setProperty("left", "auto", "important");
      widget.style.setProperty("right", "16px", "important");
      return widget;
    }
    widget = document.createElement("div");
    widget.id = WIDGET_ID;
    widget.setAttribute("aria-live", "polite");
    widget.style.cssText = [
      "position:fixed", "left:auto", "right:16px",
      "top:auto", "bottom:16px", "z-index:2147483645",
      "padding:10px 14px", "max-width:min(270px,calc(100vw - 32px))", "border-radius:16px",
      "background:rgba(20,20,24,.94)", "border:1px solid rgba(255,255,255,.12)", "color:#fff",
      "box-shadow:0 10px 28px rgba(0,0,0,.45)",
      "font:12px/1.4 'Google Sans','Segoe UI',Arial,sans-serif", "pointer-events:none", "text-align:left", "direction:ltr"
    ].join(";");
    for (const [name, value] of Object.entries({ position: "fixed", left: "auto", right: "16px", top: "auto", bottom: "16px" })) {
      widget.style.setProperty(name, value, "important");
    }
    document.body.appendChild(widget);
    return widget;
  }

  function render() {
    const widget = ensureWidget();
    if (!widget) return;
    if (!snapshot?.connected) {
      widget.textContent = "Pakflow credits: sign in to Pakflow";
      return;
    }
    const model = displayModel();
    const cost = core.normalizeConfig(snapshot.config).modelCosts[model.id];
    widget.replaceChildren();
    const balance = document.createElement("strong");
    balance.style.display = "block";
    balance.textContent = `Pakflow credits: ${snapshot.unlimited ? "Unlimited" : snapshot.balance.toLocaleString()}`;
    const detail = document.createElement("span");
    detail.style.color = "#b8b8b8";
    detail.textContent = `${model.label} · ${cost.toLocaleString()} credits per video`;
    widget.append(balance, detail);
    if (billingError) {
      const error = document.createElement('span');
      error.style.cssText = 'display:block;color:#ffb4ab;margin-top:5px';
      error.textContent = billingError;
      widget.appendChild(error);
    }
  }

  async function refresh() {
    refreshPending = false;
    if (refreshTask) { refreshAgain = true; return refreshTask; }
    const revision = snapshotRevision;
    refreshTask = (async () => { try {
      const result = await chrome.runtime.sendMessage({ type: "GET_CREDITS" });
      if (revision !== snapshotRevision) return;
      if (result?.success) { snapshot = result; render(); }
      else { snapshot = null; const widget = ensureWidget(); if (widget) widget.textContent = result?.error || "Pakflow credits unavailable"; }
    } catch (_) { /* The extension may be reloading. */ }
    })();
    try { await refreshTask; } finally {
      refreshTask = null;
      if (refreshAgain) { refreshAgain = false; scheduleRefresh(); }
    }
  }

  function notifyCredit(message) {
    const widget = ensureWidget();
    if (!widget) return;
    let stack = document.getElementById('flowbymk-credit-notifications');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'flowbymk-credit-notifications';
      stack.setAttribute('aria-live', 'polite');
      stack.setAttribute('role', 'status');
      stack.style.cssText = 'position:fixed;left:auto;right:16px;z-index:2147483646;display:flex;flex-direction:column;gap:8px;max-width:min(340px,calc(100vw - 32px));pointer-events:none;font:13px/1.4 "Google Sans","Segoe UI",Arial,sans-serif';
      document.body.appendChild(stack);
    }
    stack.style.setProperty('left', 'auto', 'important');
    stack.style.setProperty('right', '16px', 'important');
    stack.style.bottom = `${Math.max(74, widget.getBoundingClientRect().height + 26)}px`;
    const toast = document.createElement('div');
    toast.style.cssText = 'padding:11px 15px;border-radius:14px;background:rgba(21,128,61,.96);color:#fff;border:1px solid rgba(74,222,128,.7);box-shadow:0 10px 26px rgba(0,0,0,.4)';
    toast.textContent = message;
    stack.appendChild(toast);
    while (stack.children.length > 3) stack.firstElementChild.remove();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!reduced && toast.animate) toast.animate([{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 240, easing: 'ease-out' });
    window.setTimeout(() => {
      if (!toast.isConnected) return;
      if (!reduced && toast.animate) {
        const animation = toast.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px)' }], { duration: 200, fill: 'forwards' });
        animation.finished.then(() => toast.remove()).catch(() => toast.remove());
      } else toast.remove();
    }, 4200);
  }

  function applyCharge(result, key) {
    billingError = '';
    snapshotRevision++;
    snapshot = result;
    render();
    if (!completedCharges.has(key)) {
      completedCharges.add(key);
      if (completedCharges.size > 2000) completedCharges.delete(completedCharges.values().next().value);
      const deducted = result.deducted ?? (result.unlimited ? 0 : result.cost);
      if (deducted > 0) notifyCredit(`-${deducted.toLocaleString()} Credits`);
      else if (result.unlimited) notifyCredit('Completed — Unlimited plan');
    }
  }

  async function billingMessage(message) {
    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { result = await chrome.runtime.sendMessage(message); }
      catch (error) { result = { success: false, retryable: true, error: error.message }; }
      if (result?.success || !result?.retryable) break;
      if (attempt < 2) await new Promise(resolve => window.setTimeout(resolve, 500 * (attempt + 1)));
    }
    return result;
  }

  function pageRoots() {
    if (globalThis.FlowPerf) return globalThis.FlowPerf.roots();
    const roots = [document];
    for (let i = 0; i < roots.length; i++) {
      for (const element of roots[i].querySelectorAll("*")) if (element.shadowRoot) roots.push(element.shadowRoot);
    }
    return roots;
  }

  function displayModel() {
    if (selectedOverride) return core.modelById(selectedOverride);
    for (const root of pageRoots()) {
      const label = root.querySelector("[data-flowbymk-display-model]")?.getAttribute("data-flowbymk-display-model");
      const model = core.MODELS.find(item => item.label === label);
      if (model) return model;
    }
    return core.modelById(snapshot?.selectedModel);
  }

  function scheduleRefresh() {
    if (stopped) return;
    if (refreshTask) { refreshAgain = true; return; }
    if (refreshPending) return;
    refreshPending = true;
    window.setTimeout(refresh, 50);
  }

  function isGenerationButton(button) {
    if (!button || button.closest("[data-flowbymk-custom-menu], #flowbymk-local-credits")) return false;
    if (button.closest("[role='tablist'], [role='menu'], [role='listbox']") ||
        button.matches("[role='tab'], [role='menuitem'], [role='option']")) return false;
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || button.hasAttribute("aria-haspopup")) return false;
    const label = `${button.textContent || ""} ${button.getAttribute("aria-label") || ""} ${button.getAttribute("title") || ""}`.toLowerCase();
    if (/\b(new|open|project|download|upscale)\b/.test(label)) return false;
    if (/\b(generate|create)\b/.test(label) || (button.type === "submit" && /\bvideo\b|\bimage\b/.test(label))) return true;
    if (!/\b(arrow_forward|arrow_upward|send)\b/.test(label)) return false;
    let container = button.parentElement;
    for (let depth = 0; container && depth < 4; depth++, container = container.parentElement) {
      if (container.querySelector("textarea, [contenteditable='true']")) return true;
    }
    return false;
  }

  function blockIfUnavailable(event) {
    const model = displayModel();
    const cost = core.normalizeConfig(snapshot?.config).modelCosts[model.id];
    const message = !snapshot?.connected ? "Sign in to Pakflow before creating videos." :
      (!snapshot.unlimited && Number.isFinite(cost) && snapshot.balance < cost ?
        `Not enough Pakflow credits for ${model.label}.` : "");
    if (!message) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const widget = ensureWidget();
    if (widget) widget.textContent = message;
    return true;
  }

  async function completeVideo(requestId, operationId, job, output) {
    if (output.completing || output.done) return;
    output.completing = true;
    try {
      const registered = await job.registration;
      const bound = await output.binding;
      if (!registered?.success || (bound && !bound.success)) {
        billingError = registered?.error || bound?.error || 'Could not track this video. Tap Refresh in Pakflow and try again.';
        output.done = true;
        render();
        return;
      }
      const result = await billingMessage({ type: 'COMPLETE_GENERATION', requestId, operationId });
      if (result?.success) { output.done = true; applyCharge(result, operationId); }
      else {
        output.done = !result?.retryable;
        billingError = result?.error || 'Could not record the completed video.';
        render();
      }
    } finally { output.completing = false; }
  }

  // Generation billing requires a new submission linked to a completed output.
  window.addEventListener("message", async event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.phase === 'observer-ready') {
      window.postMessage({ channel: CHANNEL, phase: 'bridge-ready' }, location.origin);
      if (restoredJobs.length) window.postMessage({ channel: CHANNEL, phase: 'restore', jobs: restoredJobs }, location.origin);
      return;
    }
    if (typeof data.requestId !== "string" ||
        !/^request:[a-f0-9-]{36}$/i.test(data.requestId)) return;
    if (data.phase === "started") {
      // The initial balance may still be loading. The worker checks the paid
      // session; dropping this start would lose the later completion charge.
      for (const [id, job] of pendingVideos) if (Date.now() - job.at > 2 * 60 * 60 * 1000) pendingVideos.delete(id);
      if (pendingVideos.has(data.requestId) || [...pendingVideos.values()].filter(job => !job.outputs.size || [...job.outputs.values()].some(output => !output.done)).length >= 100) return;
      const hasVisibleSelection = selectedOverride || snapshot?.selectedModel || pageRoots().some(root => root.querySelector('[data-flowbymk-display-model]'));
      const model = hasVisibleSelection ? Promise.resolve(displayModel().id) : initialModel;
      const registration = model.then(id => chrome.runtime.sendMessage({ type: "REGISTER_GENERATION", requestId: data.requestId, model: id }))
        .catch(error => ({ success: false, error: error.message }));
      pendingVideos.set(data.requestId, { registration, outputs: new Map(), at: Date.now() });
      return;
    }
    const job = pendingVideos.get(data.requestId);
    if (!job) return;
    if (data.phase === 'tracking_error') {
      billingError = data.error || 'Could not track the video response.';
      render();
      pendingVideos.delete(data.requestId);
      await job.registration;
      chrome.runtime.sendMessage({ type: 'CANCEL_GENERATION', requestId: data.requestId }).catch(() => {});
      return;
    }
    if (data.phase === 'tracked' && typeof data.operationId === 'string') {
      const output = job.outputs.get(data.operationId) || {};
      output.binding = (output.binding || job.registration).then(result => result?.success
        ? chrome.runtime.sendMessage({ type: 'BIND_GENERATION', requestId: data.requestId,
          operationId: data.operationId, aliases: data.aliases }) : result)
        .catch(error => ({ success: false, error: error.message }));
      job.outputs.set(data.operationId, output);
      return;
    }
    if (data.phase === "failed") {
      if (data.operationId) { const output = job.outputs.get(data.operationId); if (output) output.done = true; }
      else pendingVideos.delete(data.requestId);
      await job.registration;
      chrome.runtime.sendMessage({ type: "CANCEL_GENERATION", requestId: data.requestId, operationId: data.operationId }).catch(() => {});
      return;
    }
    if (data.phase !== "completed" || typeof data.operationId !== "string" ||
        !/^[a-zA-Z0-9_:./-]{8,240}$/.test(data.operationId)) return;
    const output = job.outputs.get(data.operationId) || {};
    output.confirmed = true;
    job.outputs.set(data.operationId, output);
    await completeVideo(data.requestId, data.operationId, job, output);
  });

  async function restoreVideos() {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'GET_GENERATIONS' });
      if (!result?.success || !Array.isArray(result.jobs)) return;
      restoredJobs = result.jobs;
      for (const saved of restoredJobs) {
        if (!pendingVideos.has(saved.requestId)) pendingVideos.set(saved.requestId, {
          registration: Promise.resolve({ success: true }), outputs: new Map(), at: Date.now()
        });
      }
      window.postMessage({ channel: CHANNEL, phase: 'restore', jobs: restoredJobs }, location.origin);
    } catch (_) { /* Normal before the portal is connected. */ }
  }
  window.postMessage({ channel: CHANNEL, phase: 'bridge-ready' }, location.origin);
  restoreVideos();

  window.addEventListener('flowbymk-model-selected', event => {
    const model = core.MODELS.find(item => item.id === event.detail?.model);
    if (!model) return;
    selectedOverride = model.id;
    if (snapshot) snapshot.selectedModel = model.id;
    const cost = core.normalizeConfig(snapshot?.config).modelCosts[model.id];
    render();
    notifyCredit(`${model.id === 'omni_flash' ? 'Omni' : model.label} model selected — ${cost.toLocaleString()} credits per video.`);
  });

  function is4KDownload(button) {
    if (!button || button.closest('[data-flowbymk-custom-menu]') || button.disabled ||
        button.getAttribute('aria-disabled') === 'true' || button.hasAttribute('data-disabled')) return false;
    const label = `${button.textContent || ''} ${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`;
    if (!/\b4\s*k\b|\b2160p\b/i.test(label) || /image|photo/i.test(label)) return false;
    const menu = button.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]');
    const context = `${menu?.textContent || ''} ${menu?.getAttribute('aria-label') || ''}`;
    return /download.*(?:4\s*k|2160p)|(?:4\s*k|2160p).*download/i.test(label) ||
      Boolean(menu && !/image|photo/i.test(context) && /download|720p|1080p|GIF/i.test(context));
  }

  async function download4K(button) {
    if (pendingDownloads.has(button)) return;
    const cost = core.normalizeConfig(snapshot?.config).downloadCosts.video4k;
    if (!snapshot?.connected || (!snapshot.unlimited && snapshot.balance < cost)) {
      billingError = !snapshot?.connected ? 'Sign in to Pakflow before downloading.' : 'Not enough Pakflow credits for a 4K download.';
      render();
      return;
    }
    const task = { requestId: 'download:' + crypto.randomUUID(), running: false };
    pendingDownloads.set(button, task);
    notifyCredit(snapshot.unlimited ? '4K video download starting — included in Unlimited plan' :
      `4K video download pending/starting — ${cost.toLocaleString()} credits will be deducted`);
    await finishDownload(button, task);
  }

  async function finishDownload(button, task) {
    if (task.running || stopped) return;
    task.running = true;
    try {
      const result = await billingMessage({ type: 'START_4K_DOWNLOAD', requestId: task.requestId });
      if (result?.success) {
        applyCharge(result, task.requestId);
        recentDownloads.set(button, Date.now());
        replayDownloads.add(button);
        button.click();
        pendingDownloads.delete(button);
      } else {
        billingError = result?.error || 'Could not start the 4K download.';
        if (!result?.retryable) pendingDownloads.delete(button);
        render();
      }
    } finally { task.running = false; }
  }

  function intercept4K(event, button) {
    if (!is4KDownload(button)) return false;
    if (replayDownloads.has(button)) { replayDownloads.delete(button); return true; }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (Date.now() - (recentDownloads.get(button) || 0) < 1000) return true;
    download4K(button);
    return true;
  }

  document.addEventListener("click", (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    const button = path.find((node) => node instanceof Element && node.matches("button, a, [role='button'], [role='menuitem'], [role='menuitemradio'], [role='option']"));
    if (intercept4K(event, button)) return;
    if (!isGenerationButton(button)) return;
    if (blockIfUnavailable(event)) return;
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      const button = event.composedPath().find(node => node instanceof Element && node.matches("button, a, [role='menuitem'], [role='menuitemradio'], [role='option']"));
      if (intercept4K(event, button)) return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    const field = path.find((node) => node instanceof Element &&
      (node.matches("textarea, [contenteditable='true'], input[type='text'][placeholder*='prompt' i], input[type='text'][placeholder*='describe' i]")));
    if (!field || !String(field.value || field.textContent || "").trim()) return;
    if (blockIfUnavailable(event)) return;
  }, true);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && ["displayModel", "flowState", "flowMKCreditUpdate"].some((key) => changes[key])) {
      // A different Flow tab can commit a charge while this tab's balance
      // request is still in flight. Apply that committed balance immediately.
      snapshotRevision++;
      const committed = changes.flowMKCreditUpdate?.newValue?.credits;
      if (committed?.success && committed.connected && Number.isFinite(committed.balance)) snapshot = committed;
      if (changes.flowState?.newValue?.status === 'disconnected') snapshot = null;
      if (changes.displayModel) selectedOverride = null;
      if (snapshot && changes.displayModel) snapshot.selectedModel = core.modelById(changes.displayModel.newValue).id;
      render();
      scheduleRefresh();
    }
  });

  if (document.body) { ensureWidget(); scheduleRefresh(); }
  else document.addEventListener("DOMContentLoaded", () => { ensureWidget(); scheduleRefresh(); }, { once: true });
  const interval = window.setInterval(() => {
    scheduleRefresh();
    for (const [requestId, job] of pendingVideos) for (const [operationId, output] of job.outputs) {
      if (output.confirmed && !output.done) completeVideo(requestId, operationId, job, output);
    }
    for (const [button, task] of pendingDownloads) finishDownload(button, task);
  }, 30000);
  window.addEventListener("focus", scheduleRefresh);
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    window.clearInterval(interval);
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) scheduleRefresh();
  });
})();
