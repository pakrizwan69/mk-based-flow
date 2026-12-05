// Route every video submit through Flow's Lite lower-priority wire model.
// This runs in MAIN before the passive generation observer and changes no UI.
(() => {
  "use strict";
  const host = location.hostname.toLowerCase();
  if (host !== "flow.google.com" && !host.endsWith(".flow.google.com") &&
      host !== "labs.google" && !host.endsWith(".labs.google")) return;
  if (host.includes("labs.google") &&
      !/^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(location.pathname)) return;
  if (window.__flowMKVideoRouting) return;
  window.__flowMKVideoRouting = true;

  const MODELS = Object.freeze({
    YhhmEf: "veo_3_1_t2v_lite_low_priority",
    eb1hJf: "veo_3_1_i2v_lite_low_priority",
    MZZa6b: "veo_3_1_r2v_lite_low_priority"
  });
  const VIDEO_RPC = new Set([...Object.keys(MODELS), "nprQif"]);
  const BATCH_PATH = /\/_\/AiSandboxAngularFrontend\/data\/batchexecute\/?$/;
  const REST_PATH = /\/video:(batchAsyncGenerateVideo[A-Za-z]*)\/?$/;

  function route(url, method) {
    if (String(method || "GET").toUpperCase() !== "POST") return null;
    try {
      const target = new URL(url, location.href);
      if (target.origin === location.origin && BATCH_PATH.test(target.pathname)) {
        const ids = (target.searchParams.get("rpcids") || "").split(",").filter(id => VIDEO_RPC.has(id));
        return { kind: "batch", ids };
      }
      if (target.protocol === "https:" && target.hostname === "aisandbox-pa.googleapis.com") {
        const name = target.pathname.match(REST_PATH)?.[1];
        return name && !/upscale|upsample|extend|edit/i.test(name) ? { kind: "rest", name } : null;
      }
    } catch (_) { /* An invalid URL belongs to the original caller. */ }
    return null;
  }

  function modelFor(rpc, current) {
    if (typeof current !== "string" || !current) throw new Error("Video model is missing from Flow's request.");
    const explicitDuration = current.match(/(?:^|_)(\d+)s(?:_|$)/i)?.[1];
    if (explicitDuration && ![4, 6, 8].includes(Number(explicitDuration)))
      throw new Error(`The lower-priority model does not support ${explicitDuration}s video.`);
    if (rpc === "nprQif") throw new Error("This video mode has no verified lower-priority model.");
    // Flow's 4s/6s text variants use distinct keys. Keep the chosen duration.
    const duration = explicitDuration === "4" || explicitDuration === "6" ? explicitDuration : null;
    if (rpc === "MZZa6b" && duration) throw new Error("References require the 8s lower-priority model.");
    if (rpc === "eb1hJf" && duration) throw new Error("This frame duration has no verified lower-priority model.");
    const base = MODELS[rpc];
    if (!base) throw new Error("Unknown Flow video request.");
    return duration && rpc === "YhhmEf"
      ? base.replace("_low_priority", `_${duration}s_low_priority`) : base;
  }

  function rewriteBatch(value, routeInfo) {
    let outer;
    try { outer = JSON.parse(value); }
    catch (error) {
      if (!routeInfo.ids.length && ![...VIDEO_RPC].some(id => value.includes(id))) return value;
      throw error;
    }
    if (!Array.isArray(outer)) {
      if (!routeInfo.ids.length) return value;
      throw new Error("Flow video request shape changed.");
    }
    let found = 0;
    for (const group of outer) {
      if (!Array.isArray(group)) continue;
      for (const entry of group) {
        if (!Array.isArray(entry) || !VIDEO_RPC.has(entry[0])) continue;
        const inner = JSON.parse(entry[1]);
        const request = inner?.[0]?.[0];
        const slot = entry[0] === "MZZa6b" ? 2 : 1;
        if (!Array.isArray(request)) throw new Error("Flow video request shape changed.");
        request[slot] = modelFor(entry[0], request[slot]);
        entry[1] = JSON.stringify(inner);
        found++;
      }
    }
    if (!found && !routeInfo.ids.length) return value;
    if (!found || routeInfo.ids.some(id => !outer.some(group => Array.isArray(group) &&
        group.some(entry => Array.isArray(entry) && entry[0] === id)))) {
      throw new Error("Flow video request could not be routed to lower priority.");
    }
    return JSON.stringify(outer);
  }

  function rewriteRest(value, routeInfo) {
    const payload = JSON.parse(value);
    const rpc = /reference|ingredient/i.test(routeInfo.name) ? "MZZa6b" :
      /frame|image/i.test(routeInfo.name) ? "eb1hJf" : "YhhmEf";
    let found = 0;
    function visit(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      for (const [key, value] of Object.entries(node)) {
        if (key === "videoModelKey" || key === "video_model_key" ||
            ((key === "model" || key === "modelId") && typeof value === "string" &&
              /^(?:veo_|abra_|omni_)/i.test(value))) {
          node[key] = modelFor(rpc, value);
          found++;
        } else visit(value);
      }
    }
    visit(payload);
    if (!found) throw new Error("Flow video request has no routable model key.");
    return JSON.stringify(payload);
  }

  function rewriteText(body, routeInfo) {
    if (routeInfo.kind === "rest") return rewriteRest(body, routeInfo);
    const params = new URLSearchParams(body);
    if (!params.has("f.req")) {
      if (!routeInfo.ids.length) return body;
      throw new Error("Flow video request has no f.req payload.");
    }
    const original = params.get("f.req");
    const routed = rewriteBatch(original, routeInfo);
    if (routed === original) return body;
    params.set("f.req", routed);
    return params.toString();
  }

  function rewriteBody(body, routeInfo) {
    if (routeInfo.kind === "batch" && !routeInfo.ids.length && body == null) return body;
    if (typeof body === "string") return rewriteText(body, routeInfo);
    if (body instanceof URLSearchParams) return new URLSearchParams(rewriteText(body.toString(), routeInfo));
    if (body instanceof FormData) {
      const copy = new FormData();
      let found = false;
      for (const [key, value] of body.entries()) {
        if (key === "f.req" && routeInfo.kind === "batch" && typeof value === "string") {
          const routed = rewriteBatch(value, routeInfo);
          if (routed !== value) found = true;
          copy.append(key, routed);
        } else copy.append(key, value);
      }
      if (!found && !routeInfo.ids.length) return body;
      if (!found) throw new Error("Flow video request has no routable f.req payload.");
      return copy;
    }
    if (routeInfo.kind === "batch" && !routeInfo.ids.length) return body;
    throw new Error("Flow video request body could not be routed to lower priority.");
  }

  if (typeof window.fetch === "function") {
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
      const info = route(typeof input === "string" || input instanceof URL ? input : input?.url,
        init?.method || input?.method);
      if (!info) return originalFetch.apply(this, arguments);
      try {
        if (input instanceof Request && init?.body === undefined) {
          return input.clone().text().then(body =>
            originalFetch.call(this, new Request(input, { body: rewriteBody(body, info) }), init));
        }
        const updated = { ...init, body: rewriteBody(init?.body, info) };
        return originalFetch.call(this, input, updated);
      } catch (error) { return Promise.reject(error); }
    };
  }
  if (window.XMLHttpRequest) {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    const routes = new WeakMap();
    XMLHttpRequest.prototype.open = function(method, url) {
      routes.set(this, route(url, method));
      return originalOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function(body) {
      const info = routes.get(this);
      return originalSend.call(this, info ? rewriteBody(body, info) : body);
    };
  }
})();
