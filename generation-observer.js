// Passive observer for both Flow's Labs REST API and its current batchexecute
// transport. Observe new video submissions and completed outputs; never bill
// a click, old project media, image generation, download, or rejected request.
(() => {
  "use strict";
  const host = location.hostname.toLowerCase();
  if (host !== "flow.google.com" && !host.endsWith(".flow.google.com") &&
      host !== "labs.google" && !host.endsWith(".labs.google")) return;
  if (host.includes("labs.google") && !/^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(location.pathname)) return;
  if (window.__flowMKGenerationObserver) return;
  window.__flowMKGenerationObserver = true;
  const CHANNEL = "flowbymk-video-generation-v1";
  const GENERATE_RPC = new Set(["eb1hJf", "YhhmEf", "nprQif", "MZZa6b"]);
  const POLL_RPC = new Set(["jwpduf", "Zzl0ze", "as29s"]);
  const pending = new Map(); // operation/workflow/media aliases -> one job
  const earlyResults = new Map();
  const finishedIds = new Map();
  const backlog = [];
  let bridgeReady = false;
  const MAX_PENDING = 100, TTL = 2 * 60 * 60 * 1000;
  const NON_VIDEO_RPC = new Set(["ogiZ0b", "maseQ", "SPrCad", "jHPbke"]);
  const VIDEO_MODEL_WIRE_RE = /\b(?:veo_3[0-9a-z_]*|abra_[tir]2v[0-9a-z_]*|macaron_cookie_[0-9a-z_]+|omni_flash_[tir]2v[0-9a-z_]*)\b/i;
  const API = /\/(?:video|flow):?(batchAsyncGenerateVideo[A-Za-z]*|generateVideo[A-Za-z]*|asyncGenerateVideo[A-Za-z]*|batchCheckAsyncVideoGenerationStatus[A-Za-z]*)\/?$/;
  const BATCH_PATH = /\/_\/AiSandboxAngularFrontend\/data\/batchexecute(?:[;/].*)?$/;
  function validId(value) { return typeof value === "string" && /^[a-zA-Z0-9_:./-]{8,240}$/.test(value) ? value : ""; }
  function isFlowApiHost(url) {
    return url.origin === location.origin ||
      url.hostname === "aisandbox-pa.googleapis.com" ||
      url.hostname.endsWith(".aisandbox-pa.googleapis.com") ||
      url.hostname.endsWith("-aisandbox-pa.googleapis.com");
  }
  function clearJobTimer(job) {
    if (job?.terminalTimer) { clearTimeout(job.terminalTimer); job.terminalTimer = null; }
  }
  function notify(phase, requestId, operationId, extra = {}) {
    const message = { channel: CHANNEL, phase, requestId, ...(operationId ? { operationId } : {}), ...extra };
    if (!bridgeReady) { backlog.push(message); if (backlog.length > 600) backlog.shift(); }
    window.postMessage(message, location.origin);
  }
  function decodeBodyString(body) {
    if (typeof body === "string") return body;
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      try { return new TextDecoder().decode(body); } catch (_) { return null; }
    }
    return null;
  }
  function analyzeBatchBody(body) {
    const textBody = decodeBodyString(body);
    const encoded = textBody != null ? new URLSearchParams(textBody).get("f.req") :
      body instanceof URLSearchParams || body instanceof FormData ? body.get("f.req") : null;
    if (typeof encoded !== "string") return { rpcIds: [], dynamicGenRpcs: new Set() };
    try {
      const groups = JSON.parse(encoded);
      if (!Array.isArray(groups)) return { rpcIds: [], dynamicGenRpcs: new Set() };
      const rpcIds = [];
      const dynamicGenRpcs = new Set();
      for (const group of groups) {
        for (const entry of Array.isArray(group) ? group : []) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
          const rpc = entry[0];
          if (GENERATE_RPC.has(rpc) || POLL_RPC.has(rpc)) {
            rpcIds.push(rpc);
          } else if (!NON_VIDEO_RPC.has(rpc) && typeof entry[1] === "string" &&
              VIDEO_MODEL_WIRE_RE.test(entry[1]) && !/(?:upscale|upsample)/i.test(entry[1])) {
            rpcIds.push(rpc);
            dynamicGenRpcs.add(rpc);
          }
        }
      }
      return { rpcIds: [...new Set(rpcIds)], dynamicGenRpcs };
    } catch (_) { return { rpcIds: [], dynamicGenRpcs: new Set() }; }
  }
  function needsRequestBody(input, init) {
    if (typeof Request !== "function" || !(input instanceof Request) || init?.body != null || input.bodyUsed) return false;
    try {
      const url = new URL(input.url);
      return url.protocol === "https:" && isFlowApiHost(url) &&
        (BATCH_PATH.test(url.pathname) || url.hostname.includes("aisandbox-pa.googleapis.com")) &&
        String(init?.method || input.method).toUpperCase() === "POST";
    } catch (_) { return false; }
  }
  function endpoint(input, init, body = init?.body) {
    try {
      const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, location.href);
      if (url.protocol !== "https:" || !isFlowApiHost(url)) return null;
      const method = String(init?.method || input?.method || "GET").toUpperCase();
      if (method === "GET" && /\/media\/[^/]+\/?$/.test(url.pathname))
        return { kind: "media", mediaId: validId(decodeURIComponent(url.pathname.split("/").filter(Boolean).pop())), generation: false };
      if (method !== "POST") return null;
      if (url.origin === location.origin && BATCH_PATH.test(url.pathname)) {
        const queryIds = (url.searchParams.get("rpcids") || "").split(",").filter(Boolean);
        const bodyAnalysis = analyzeBatchBody(body);
        const rpcIds = [...new Set([...queryIds, ...bodyAnalysis.rpcIds])];
        const dynamicGenRpcs = bodyAnalysis.dynamicGenRpcs;
        const tracked = rpcIds.some(id => GENERATE_RPC.has(id) || POLL_RPC.has(id) || dynamicGenRpcs.has(id));
        return tracked
          ? {
            kind: "rpc", rpcIds, dynamicGenRpcs,
            generation: rpcIds.some(id => GENERATE_RPC.has(id) || dynamicGenRpcs.has(id))
          } : null;
      }
      const match = url.pathname.match(API);
      return match && !/upscale|upsample|extend|edit/i.test(match[1])
        ? { kind: "rest", generation: /GenerateVideo/i.test(match[1]) && !/Check/i.test(match[1]) } : null;
    } catch (_) { return null; }
  }
  function unwrap(payload) {
    while (payload && typeof payload === "object" && !Array.isArray(payload) && (payload.result || payload.data)) payload = payload.result || payload.data;
    return payload;
  }
  function status(entry) {
    return String(entry?.status || entry?.operation?.status || entry?.mediaMetadata?.mediaStatus?.mediaGenerationStatus || "").toUpperCase();
  }
  function failed(entry) {
    return Boolean(entry?.error || entry?.operation?.error) || /FAIL|ERROR|CANCEL|REJECT/.test(status(entry));
  }
  function completed(entry) {
    if (failed(entry)) return false;
    if (/^(?:(?:MEDIA|VIDEO)_GENERATION_STATUS_|WORKFLOW_STATUS_)?(?:SUCCESSFUL|SUCCEEDED|SUCCESS|COMPLETED|DONE)$/.test(status(entry))) return true;
    const op = entry?.operation || entry;
    if (op?.done === true && ((op.response?.video && Object.keys(op.response.video).length > 0) ||
        [op.response?.videos, op.response?.generatedVideos, op.response?.generatedSamples].some(items => Array.isArray(items) && items.length > 0))) return true;
    // A final signed video URL is rendered-output evidence, including REST
    // media responses which return a URL instead of MP4 bytes.
    const video = entry?.video || entry?.media?.video;
    if (video && ['url', 'uri', 'fifeUrl', 'downloadUrl', 'videoUrl'].some(key => {
      try { return new URL(video[key]).protocol === 'https:'; } catch (_) { return false; }
    })) return true;
    const encoded = entry?.video?.encodedVideo;
    // Workflow media metadata also uses encodedVideo; only MP4 ftyp is final.
    try { return typeof encoded === "string" && encoded.length >= 16 && atob(encoded.slice(0, 24)).slice(4, 8) === "ftyp"; }
    catch (_) { return false; }
  }
  function prune() {
    for (const [id, job] of pending) if (Date.now() - job.at > TTL) { clearJobTimer(job); pending.delete(id); }
    for (const [id, result] of earlyResults) if (Date.now() - result.at > 30000) earlyResults.delete(id);
    for (const [id, at] of finishedIds) if (Date.now() - at > TTL) finishedIds.delete(id);
    while (finishedIds.size > 2000) finishedIds.delete(finishedIds.keys().next().value);
    while (earlyResults.size > MAX_PENDING) earlyResults.delete(earlyResults.keys().next().value);
  }
  function track(id, requestId, aliases = []) {
    if (!validId(id)) return null;
    if (finishedIds.has(id) || aliases.some(alias => finishedIds.has(alias))) return null;
    let job = pending.get(id) || aliases.map(alias => pending.get(alias)).find(Boolean);
    if (!job) {
      if (!requestId || new Set(pending.values()).size >= MAX_PENDING) return null;
      job = { id, requestId, at: Date.now() };
    }
    for (const alias of [id, ...aliases]) if (validId(alias)) pending.set(alias, job);
    notify('tracked', job.requestId, job.id, { aliases: [...pending].filter(([, other]) => other === job).map(([alias]) => alias) });
    return job;
  }
  function finish(id, entry) {
    if (!validId(id) || (!failed(entry) && !completed(entry))) return;
    const job = pending.get(id);
    if (!job) { earlyResults.set(id, { entry, at: Date.now() }); return; }
    clearJobTimer(job);
    for (const [alias, other] of pending) if (other === job) { pending.delete(alias); earlyResults.delete(alias); finishedIds.set(alias, Date.now()); }
    notify(failed(entry) ? "failed" : "completed", job.requestId, job.id);
  }
  function reconcile(job) {
    if (!job) return;
    for (const [id, other] of pending) if (other === job && earlyResults.has(id)) { finish(id, earlyResults.get(id).entry); return; }
  }
  function inspectRest(payload, info, requestId) {
    prune(); payload = unwrap(payload);
    if (!payload || typeof payload !== "object" || payload.error) { if (requestId) notify("failed", requestId); return; }
    let tracked = false;
    const entries = Array.isArray(payload.operations) ? payload.operations : payload.operation ? [payload] : [];
    for (const entry of entries) {
      const id = validId(entry.operation?.name || entry.name || entry.operationId || entry.operation?.id);
      const media = validId(entry.operation?.metadata?.video?.mediaId);
      const job = info.generation && !failed(entry) ? track(id, requestId, [media]) : pending.get(id);
      tracked ||= Boolean(job); finish(id, entry); reconcile(job);
    }
    // Low Priority returns workflows + primaryMediaId, not legacy operations.
    for (const workflow of payload.workflows || []) {
      const id = validId(workflow.name || workflow.workflowId || workflow.id), media = validId(workflow.metadata?.primaryMediaId || workflow.primaryMediaId);
      const job = info.generation && !failed(workflow) ? track(id, requestId, [media]) : pending.get(id);
      tracked ||= Boolean(job); finish(id, workflow); reconcile(job);
    }
    const media = Array.isArray(payload.media) ? payload.media : payload.name && payload.video ? [payload] : [];
    for (const entry of media) {
      const id = validId(entry.name || entry.mediaId || info.mediaId);
      if (finishedIds.has(id)) { tracked = true; continue; }
      const job = info.generation && !failed(entry) ? track(id, requestId) : pending.get(id);
      tracked ||= Boolean(job); finish(id, entry); reconcile(job);
    }
    if (info.kind === "media" && !media.length) finish(info.mediaId, payload);
    if (info.generation && !tracked) notify('tracking_error', requestId, null, { error: 'Video response could not be tracked. Reload Flow and update the extension.' });
  }

  // Wire shapes cross-checked against the primary parser:
  // https://github.com/crisng95/flowkit/blob/main/agent/services/flow_batch.py
  function rpcEnvelopes(text) {
    const results = [];
    // Google prefixes chunks with byte lengths. Scan balanced JSON instead of
    // treating those byte lengths as JS character offsets.
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "[") continue;
      const start = i; let depth = 0, quoted = false, escaped = false;
      for (; i < text.length; i++) {
        const char = text[i];
        if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
        if (char === '"') quoted = true;
        else if (char === "[") depth++;
        else if (char === "]" && --depth === 0) break;
      }
      try {
        const visit = node => {
          if (!Array.isArray(node)) return;
          if (node[0] === "wrb.fr") { results.push({ rpc: node[1], payload: typeof node[2] === "string" ? JSON.parse(node[2]) : node[2] }); return; }
          for (const child of node) visit(child);
        };
        visit(JSON.parse(text.slice(start, i + 1)));
      } catch (_) { /* Unknown chunks cannot spend credits. */ }
    }
    return results;
  }
  function walkArrays(value, visit) {
    if (!Array.isArray(value)) return;
    visit(value); for (const item of value) walkArrays(item, visit);
  }
  function hasOperationComplaint(record) {
    const detail = Array.isArray(record) ? record[5] : null;
    const block = Array.isArray(detail) && detail.length > 8 ? detail[8] : null;
    return Array.isArray(block) && block[0] === 4;
  }
  function hasFailureText(value) {
    if (typeof value === "string") return /\b(?:FAILED|FAILURE|REJECTED|CANCELLED|CANCELED|VIOLAT(?:ION|ED)|UNSAFE|PROHIBITED|POLICY)\b/i.test(value);
    if (Array.isArray(value)) return value.some(hasFailureText);
    if (value && typeof value === "object") return Object.values(value).some(hasFailureText);
    return false;
  }
  function inspectRpc(text, info, starts) {
    prune(); const seen = new Set();
    for (const { rpc, payload } of rpcEnvelopes(text)) {
      if (!info.rpcIds.includes(rpc)) continue;
      const requestId = starts.get(rpc);
      if (requestId) seen.add(rpc);
      if (!payload) { if (requestId) notify("failed", requestId); continue; }
      if (!Array.isArray(payload)) { inspectRest(payload, { kind: "rest", generation: Boolean(requestId) }, requestId); continue; }
      if (requestId) {
        const isTextOrDynamic = rpc === "YhhmEf" || Boolean(info.dynamicGenRpcs?.has(rpc));
        let records = payload[isTextOrDynamic ? 3 : 2];
        if (!Array.isArray(records) || !records.some(r => Array.isArray(r) && (validId(r[0]) || validId(r[2])))) {
          const alt = payload[isTextOrDynamic ? 2 : 3];
          if (Array.isArray(alt) && alt.some(r => Array.isArray(r) && (validId(r[0]) || validId(r[2])))) records = alt;
        }
        let found = false;
        for (const record of Array.isArray(records) ? records : []) {
          if (!Array.isArray(record)) continue;
          const id0 = validId(record[0]);
          const id2 = validId(record[2]);
          if (!id0 && !id2) continue;
          const id = isTextOrDynamic ? (id2 || id0) : (id0 || id2);
          const aliases = isTextOrDynamic ? [id0, id2].filter(validId) : (id0 ? [] : [id2]);
          const job = track(id, requestId, aliases);
          found ||= Boolean(job); reconcile(job);
        }
        if (!found) notify("failed", requestId);
      } else if (rpc === 'jwpduf') {
        walkArrays(payload, record => {
          const job = pending.get(record[0]);
          if (!job) return;
          const st = String(record[3] || "").toUpperCase();
          if (/FAIL|ERROR|CANCEL|REJECT/.test(st)) {
            finish(job.id, { status: 'FAILED' });
            return;
          }
          if (st === 'CAE' || /^(?:SUCCEEDED|SUCCESS|COMPLETED|DONE)$/.test(st)) {
            job.terminal = true;
            if (job.listingDoneMediaId) {
              finish(job.listingDoneMediaId, { status: 'COMPLETED' });
              return;
            }
            if (!hasOperationComplaint(record) && !hasFailureText(record[5]) && !job.terminalTimer) {
              // Give Zzl0ze / as29s / <video> 2.5s to resolve canonical mediaId first;
              // if the Flow UI only rendered a static placeholder tile without
              // re-fetching Zzl0ze/as29s, complete cleanly once CAE is confirmed.
              job.terminalTimer = setTimeout(() => {
                job.terminalTimer = null;
                if (pending.has(job.id)) finish(job.id, { status: 'COMPLETED' });
              }, 2500);
            }
          }
        });
      } else if (rpc === "Zzl0ze") {
        walkArrays(payload, record => {
          if (!Array.isArray(record[3])) return;
          // The outer ID is often an asset ID, detail[5] is opId, detail[4] is mediaId.
          const job = pending.get(record[0]) || pending.get(record[3][5]) || pending.get(record[3][4]);
          if (!job) return;
          if (failed(record) || failed(record[3]) || hasFailureText(record[3][8])) {
            finish(job.id, { status: 'FAILED' });
            return;
          }
          const mediaId = validId(record[3][4]);
          if (mediaId) {
            track(job.id, job.requestId, [mediaId]); reconcile(job);
            const isVideo = record[3][2] === true;
            const isDone = record[3][6] === true || record[3][6] === 1;
            if (isVideo && isDone) {
              job.listingDoneMediaId = mediaId;
              finish(mediaId, { status: 'COMPLETED' });
            }
          }
        });
      } else if (rpc === "as29s") {
        walkArrays(payload, record => {
          let matchedId = '';
          let hasVideoUrl = false;
          for (const value of record) {
            if (typeof value !== "string") continue;
            if (!matchedId) {
              const cand = validId(value);
              if (cand && pending.has(cand)) matchedId = cand;
            }
            if (!value.startsWith("https://")) continue;
            try {
              const url = new URL(value);
              if (url.hostname === "flow-content.google" && url.pathname.startsWith("/video/")) {
                finish(validId(decodeURIComponent(url.pathname.slice(7).split("/")[0])), { status: "COMPLETED" });
              } else if ((url.hostname.endsWith("googleapis.com") || url.hostname.endsWith("googleusercontent.com")) &&
                  !/\/image\//i.test(url.pathname) && /(\/video\/|\.mp4\b|video[%_/-])/i.test(value)) {
                hasVideoUrl = true;
              }
            } catch (_) {}
          }
          if (hasVideoUrl && matchedId && pending.has(matchedId)) finish(matchedId, { status: "COMPLETED" });
        });
      }
    }
    for (const [rpc, id] of starts) if (!seen.has(rpc)) notify("failed", id);
  }
  function begin(info) {
    const starts = new Map();
    if (!info?.generation) return starts;
    for (const rpc of info.kind === "rpc"
      ? info.rpcIds.filter(id => GENERATE_RPC.has(id) || info.dynamicGenRpcs?.has(id))
      : ["rest"]) {
      if (starts.has(rpc)) continue;
      const id = "request:" + crypto.randomUUID(); starts.set(rpc, id); notify("started", id);
    }
    return starts;
  }
  function fail(starts) { for (const id of starts.values()) notify("failed", id); }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== CHANNEL) return;
    if (event.data.phase === 'bridge-ready') {
      bridgeReady = true;
      for (const message of backlog.splice(0)) window.postMessage(message, location.origin);
    } else if (event.data.phase === 'restore' && Array.isArray(event.data.jobs)) {
      for (const job of event.data.jobs) {
        if (!/^request:[a-f0-9-]{36}$/i.test(job.requestId)) continue;
        for (const output of job.outputs || []) {
          const tracked = track(output.operationId, job.requestId, (output.aliases || []).filter(validId));
          reconcile(tracked);
          if (output.confirmed) finish(output.operationId, { status: 'COMPLETED' });
        }
      }
      checkRenderedVideos();
    }
  });

  // Correlate playable video elements only with IDs returned by this tab's
  // new submissions. Project history and unrelated videos cannot be billed.
  function collectDomVideos() {
    const videos = [];
    const roots = [document];
    for (let i = 0; i < roots.length; i++) {
      for (const el of roots[i].querySelectorAll('*')) {
        if (el.tagName === 'VIDEO') videos.push(el);
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return videos;
  }
  function checkRenderedVideos() {
    if (!pending.size) return;
    for (const video of collectDomVideos()) {
      if (video.readyState < 1) continue;
      let id = '';
      try {
        const url = new URL(video.currentSrc || video.src || video.querySelector('source')?.src);
        if (url.hostname === 'flow-content.google' && url.pathname.startsWith('/video/')) id = validId(decodeURIComponent(url.pathname.slice(7).split('/')[0]));
      } catch (_) {}
      if (!pending.has(id) && (video.currentSrc || video.src)) {
        for (let node = video, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
          const candidate = node.getAttribute('data-media-id') || node.getAttribute('data-operation-id');
          if (pending.has(candidate)) { id = candidate; break; }
        }
      }
      if (pending.has(id)) finish(id, { status: 'COMPLETED' });
    }
  }
  document.addEventListener('loadeddata', checkRenderedVideos, true);
  document.addEventListener('canplay', checkRenderedVideos, true);
  let domPending = false;
  const domObserver = new MutationObserver(() => {
    if (domPending || !pending.size) return;
    domPending = true;
    // Checked a few times a second while a video is generating, not after every change.
    setTimeout(() => { domPending = false; checkRenderedVideos(); }, 250);
  });
  domObserver.observe(document, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['src', 'data-media-id', 'data-operation-id'] });
  window.addEventListener('pagehide', event => { if (!event.persisted) domObserver.disconnect(); });
  window.addEventListener('pageshow', event => { if (event.persisted) checkRenderedVideos(); });
  if (typeof window.fetch === "function") {
    const original = window.fetch;
    window.fetch = function(input, init) {
      const args = arguments, context = this;
      const send = info => {
        const starts = begin(info); let task;
        try { task = original.apply(context, args); }
        catch (error) { fail(starts); throw error; }
        if (info) Promise.resolve(task).then(response => {
          if (!response.ok) { fail(starts); return; }
          const clone = response.clone();
          const parsing = info.kind === "rpc" ? clone.text().then(text => inspectRpc(text, info, starts))
            : clone.json().then(payload => inspectRest(payload, info, starts.get("rest")));
          parsing.catch(() => fail(starts));
        }, () => fail(starts)).catch(() => {});
        return task;
      };
      const info = endpoint(input, init);
      if (!info && needsRequestBody(input, init)) {
        return input.clone().text()
          .then(body => send(endpoint(input, init, body)))
          .catch(() => send(null));
      }
      return send(info);
    };
  }
  if (window.XMLHttpRequest) {
    const originalOpen = XMLHttpRequest.prototype.open, originalSend = XMLHttpRequest.prototype.send;
    const requests = new WeakMap();
    XMLHttpRequest.prototype.open = function(method, url) {
      requests.set(this, { method, url: String(url), info: endpoint(String(url), { method }) });
      return originalOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function() {
      const request = requests.get(this);
      const info = request?.info || (request && endpoint(request.url, { method: request.method }, arguments[0]));
      if (info) {
        const starts = begin(info);
        this.addEventListener("loadend", () => {
          if (this.status < 200 || this.status >= 300) { fail(starts); return; }
          try {
            if (info.kind === "rpc") inspectRpc(this.responseText, info, starts);
            else inspectRest(this.responseType === "json" ? this.response : JSON.parse(this.responseText), info, starts.get("rest"));
          } catch (_) { fail(starts); }
        }, { once: true });
      }
      return originalSend.apply(this, arguments);
    };
  }
  window.postMessage({ channel: CHANNEL, phase: 'observer-ready' }, location.origin);
})();
