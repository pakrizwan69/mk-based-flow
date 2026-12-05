(function () {
  "use strict";

  const SHIELD_ID = "flow-sparx-profile-shield";
  const HEADER_MAX_Y = 180;
  const RESCAN_INTERVAL_MS = 750;
  const observedRoots = new WeakSet();
  const observers = [];
  const perf = globalThis.FlowPerf;
  const blockedEvents = [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "touchstart",
    "touchend"
  ];

  let profileButton = null;
  let shield = null;
  let scheduled = false;
  let stopped = false;

  function normalizeText(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();
  }

  function isVisible(element) {
    if (!(element instanceof Element)) return false;

    const rectangle = element.getBoundingClientRect();
    if (rectangle.width <= 0 || rectangle.height <= 0) return false;

    const style = getComputedStyle(element);
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      Number(style.opacity || 1) > 0;
  }

  function containsUltra(element) {
    if (!(element instanceof Element)) return false;

    const rendered = normalizeText(element.textContent);
    const accessible = normalizeText([
      element.getAttribute("aria-label"),
      element.getAttribute("title")
    ].filter(Boolean).join(" "));

    return rendered.includes("ULTRA") || accessible.includes("ULTRA");
  }

  function collectRoots() {
    if (perf) return perf.roots();
    const roots = [document];

    for (let index = 0; index < roots.length; index += 1) {
      for (const element of roots[index].querySelectorAll("*")) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }

    return roots;
  }

  function findClickableAncestor(label) {
    const selector = [
      "button",
      "a",
      "[role='button']",
      "[tabindex]",
      "[aria-haspopup]",
      "[aria-expanded]"
    ].join(",");

    const clickable = label.closest(selector);
    if (clickable && isVisible(clickable)) return clickable;

    // Google sometimes renders the control as nested generic divs. In that
    // case, select the largest compact ancestor that still belongs only to the
    // account pill, so the avatar is covered as well as the ULTRA label.
    let fallback = label;
    let current = label.parentElement;

    for (let depth = 0; current && depth < 5; depth += 1) {
      const rectangle = current.getBoundingClientRect();
      if (rectangle.width > 220 || rectangle.height > 100 || !containsUltra(current)) break;

      fallback = current;
      const style = getComputedStyle(current);
      if (
        style.cursor === "pointer" ||
        current.hasAttribute("onclick") ||
        current.hasAttribute("aria-haspopup")
      ) {
        return current;
      }
      current = current.parentElement;
    }

    return fallback;
  }

  function findProfileButton() {
    const candidates = [];

    for (const root of collectRoots()) {
      observeRoot(root);

      // Only elements that mention ULTRA matter. Measuring every div on the page (the old
      // approach) is what made busy Flow pages crawl.
      const elements = perf
        ? new Set([
            ...root.querySelectorAll("[aria-label*='ultra' i], [title*='ultra' i]"),
            ...perf.textMatches(text => /ultra/i.test(text), { root: root === document ? document.body : root, limit: 20, maxLen: 40 })
          ])
        : root.querySelectorAll("button, [role='button'], [aria-label], [title], span, div");

      for (const element of elements) {
        if (element.id === SHIELD_ID || !isVisible(element)) continue;

        const rectangle = element.getBoundingClientRect();
        if (rectangle.top < 0 || rectangle.top > HEADER_MAX_Y) continue;
        if (rectangle.left < window.innerWidth * 0.45) continue;

        const rendered = normalizeText(element.innerText || element.textContent);
        const accessible = normalizeText([
          element.getAttribute("aria-label"),
          element.getAttribute("title")
        ].filter(Boolean).join(" "));

        const exact = rendered === "ULTRA";
        if (!rendered.includes("ULTRA") && !accessible.includes("ULTRA")) continue;

        const area = rectangle.width * rectangle.height;
        const score = (exact ? 0 : 100000) + rendered.length * 100 + area;
        candidates.push({ element, score });
      }
    }

    candidates.sort((left, right) => left.score - right.score);
    if (!candidates.length) return null;

    return findClickableAncestor(candidates[0].element);
  }

  function createShield() {
    const element = document.createElement("div");
    element.id = SHIELD_ID;
    element.tabIndex = -1;
    element.title = "Account menu locked";
    element.setAttribute("aria-hidden", "true");

    const lockBadge = document.createElement("span");
    lockBadge.setAttribute("aria-hidden", "true");
    Object.assign(lockBadge.style, {
      position: "absolute",
      left: "-24px",
      top: "50%",
      transform: "translateY(-50%)",
      display: "flex",
      width: "20px",
      height: "20px",
      alignItems: "center",
      justifyContent: "center",
      border: "1px solid rgba(174, 151, 255, 0.7)",
      borderRadius: "7px",
      background: "linear-gradient(145deg, #5a3cc7, #2b1a70)",
      boxShadow: "0 0 10px rgba(132, 91, 255, 0.55)",
      color: "#ffffff",
      pointerEvents: "none"
    });

    const svgNamespace = "http://www.w3.org/2000/svg";
    const lockSvg = document.createElementNS(svgNamespace, "svg");
    lockSvg.setAttribute("viewBox", "0 0 24 24");
    lockSvg.setAttribute("width", "13");
    lockSvg.setAttribute("height", "13");
    lockSvg.setAttribute("aria-hidden", "true");

    const lockPath = document.createElementNS(svgNamespace, "path");
    lockPath.setAttribute("fill", "currentColor");
    lockPath.setAttribute(
      "d",
      "M17 8h-1V6a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2Zm-7-2a2 2 0 1 1 4 0v2h-4V6Zm3 10.73V18h-2v-1.27a2 2 0 1 1 2 0Z"
    );

    lockSvg.appendChild(lockPath);
    lockBadge.appendChild(lockSvg);
    element.appendChild(lockBadge);

    Object.assign(element.style, {
      position: "fixed",
      display: "none",
      zIndex: "2147483647",
      margin: "0",
      padding: "0",
      border: "0",
      background: "rgba(0, 0, 0, 0.001)",
      pointerEvents: "auto",
      touchAction: "none",
      userSelect: "none",
      cursor: "not-allowed",
      boxSizing: "border-box",
      overflow: "visible"
    });

    document.body.appendChild(element);
    return element;
  }

  function eventTouchesLockedArea(event) {
    const path = typeof event.composedPath === "function"
      ? event.composedPath()
      : [];

    const touchesShield = Boolean(shield) &&
      (event.target === shield || path.includes(shield));

    const targetIsNode = event.target instanceof Node;
    const touchesProfile = Boolean(profileButton) && targetIsNode &&
      (event.target === profileButton || profileButton.contains(event.target) || path.includes(profileButton));

    return touchesShield || touchesProfile;
  }

  function blockEvent(event) {
    if (!eventTouchesLockedArea(event)) return;

    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function blockKeyboard(event) {
    if (!profileButton) return;

    const root = profileButton.getRootNode();
    const activeElement = root && "activeElement" in root
      ? root.activeElement
      : document.activeElement;

    const eventTargetIsNode = event.target instanceof Node;
    const activeIsNode = activeElement instanceof Node;
    const targetsProfile =
      (eventTargetIsNode && (event.target === profileButton || profileButton.contains(event.target))) ||
      (activeIsNode && (activeElement === profileButton || profileButton.contains(activeElement)));

    if (!targetsProfile) return;
    if (!["Enter", " ", "Spacebar", "ArrowDown"].includes(event.key)) return;

    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (typeof profileButton.blur === "function") profileButton.blur();
  }

  function blockFocus(event) {
    if (!profileButton || !(event.target instanceof Node)) return;
    if (event.target !== profileButton && !profileButton.contains(event.target)) return;

    if (typeof event.target.blur === "function") event.target.blur();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function disableProfileButton(button) {
    profileButton = button;
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("data-flow-sparx-locked", "true");
    button.tabIndex = -1;
    if ("inert" in button) button.inert = true;
    button.style.cursor = "not-allowed";
  }

  function positionShield() {
    if (!shield || !profileButton || !isVisible(profileButton)) {
      if (shield) shield.style.display = "none";
      return;
    }

    const rectangle = profileButton.getBoundingClientRect();
    const padding = 3;
    shield.style.left = `${Math.round(rectangle.left - padding)}px`;
    shield.style.top = `${Math.round(rectangle.top - padding)}px`;
    shield.style.width = `${Math.round(rectangle.width + padding * 2)}px`;
    shield.style.height = `${Math.round(rectangle.height + padding * 2)}px`;
    shield.style.borderRadius = getComputedStyle(profileButton).borderRadius || "12px";
    shield.style.display = "block";
  }

  function observeRoot(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);

    const observer = new MutationObserver((mutations) => {
      const meaningful = mutations.some((mutation) => {
        const target = mutation.target;
        return !shield || (target !== shield && !shield.contains(target));
      });
      if (meaningful) scheduleSync();
    });

    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      // Excluding style prevents the shield's own repositioning from creating
      // a mutation feedback loop. The interval handles layout-only changes.
      attributeFilter: ["class", "aria-label", "aria-expanded", "aria-haspopup"]
    });
    observers.push(observer);
  }

  function syncShield() {
    scheduled = false;
    if (stopped || !document.body) return;

    if (!shield || !shield.isConnected) shield = createShield();

    const currentButtonIsValid = profileButton &&
      profileButton.isConnected &&
      isVisible(profileButton) &&
      containsUltra(profileButton);

    if (!currentButtonIsValid) {
      profileButton = findProfileButton();
      if (profileButton) disableProfileButton(profileButton);
    }

    positionShield();
  }

  const runSync = perf ? perf.throttle(() => syncShield(), 400, { idle: false }) : null;
  function scheduleSync() {
    if (stopped) return;
    if (runSync) { runSync(); return; } // at most every 400 ms, paused in hidden tabs
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(syncShield);
  }

  for (const eventName of blockedEvents) {
    document.addEventListener(eventName, blockEvent, {
      capture: true,
      passive: false
    });
  }

  document.addEventListener("keydown", blockKeyboard, {
    capture: true,
    passive: false
  });
  document.addEventListener("focusin", blockFocus, {
    capture: true,
    passive: false
  });

  function start() {
    if (!document.documentElement) {
      window.setTimeout(start, 25);
      return;
    }
    observeRoot(document);
    scheduleSync();
  }

  window.addEventListener("resize", scheduleSync, { passive: true });
  window.addEventListener("scroll", scheduleSync, { passive: true, capture: true });

  const intervalId = perf ? perf.interval(scheduleSync, 3000) : window.setInterval(scheduleSync, RESCAN_INTERVAL_MS);
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    window.clearInterval(intervalId);
    for (const observer of observers) observer.disconnect();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) scheduleSync(); });

  start();
})();

// Model selection is owned by omni-lite.js; do not lock native model rows here.


/*
 * Project / Media privacy lock
 * On the Flow home page, hide existing project cards locally while leaving
 * Google's native "New Project" control visible and usable. This does not
 * delete or modify any server-side projects.
 */
(function () {
  "use strict";

  const LOCK_ATTR = "data-flow-sparx-project-hidden";
  const NEW_PROJECT_RE = /\bNEW\s+PROJECT\b/i;
  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  const LABS_FLOW_PATH = "/fx/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*/)?tools/flow";
  const PROJECT_HREF_RE = new RegExp("^(?:" + LABS_FLOW_PATH + ")?/project/" + UUID + "(?:/|$)", "i");
  const LABS_HOME_RE = new RegExp("^" + LABS_FLOW_PATH + "/?$", "i");
  const HIDDEN = new WeakSet();
  const perf = globalThis.FlowPerf;
  // A card's date/time stamp, e.g. "SEP 09 - 14:30" (any month).
  const STAMP_RE = /^[A-Z]{3,4}\.?\s*\d{1,2}\s*[-\u2013\u00b7\u2022]\s*\d{1,2}:\d{2}(?:\s*[AP]M)?$/;
  let stopped = false;
  let timer = null;

  function text(el) {
    return String(el?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();
  }

  function visible(el) {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity || 1) > 0;
  }

  function isNewProject(el) {
    return NEW_PROJECT_RE.test(text(el)) && text(el).length <= 160;
  }

  function hasProjectHref(el) {
    if (!(el instanceof Element)) return false;
    const href = el.getAttribute("href");
    if (!href) return false;
    try {
      const url = new URL(href, location.origin);
      return url.origin === location.origin && PROJECT_HREF_RE.test(url.pathname);
    } catch (_) {
      return false;
    }
  }

  function containsProjectLink(el) {
    if (!(el instanceof Element)) return false;
    if (hasProjectHref(el)) return true;
    return Array.from(el.querySelectorAll("a[href]"))
      .some(a => hasProjectHref(a));
  }

  function findCard(link) {
    let cur = link;
    let best = link;

    for (let depth = 0; cur && depth < 8; depth++, cur = cur.parentElement) {
      const r = cur.getBoundingClientRect();
      // A huge container can't be a card or the New Project button: stop before reading its text.
      if (r.width > 1000 || r.height > 750) break;
      if (isNewProject(cur)) return null;
      const t = text(cur);

      // Project cards in Flow are compact clickable containers. Prefer the
      // smallest ancestor that contains the project link but is large enough
      // to remove the complete card (image + timestamp), without swallowing
      // the whole page/grid.
      if (r.width > 150 && r.height > 80 && r.width < 900 && r.height < 650) {
        best = cur;
      }
      if (r.width > 1000 || r.height > 750) break;
      if (t.length > 300 && depth > 2) break;
    }
    return best;
  }

  function hide(el) {
    if (!(el instanceof Element) || HIDDEN.has(el)) return;
    if (isNewProject(el)) return;
    HIDDEN.add(el);
    el.setAttribute(LOCK_ATTR, "true");
    el.setAttribute("aria-hidden", "true");
    el.style.setProperty("display", "none", "important");
    el.style.setProperty("pointer-events", "none", "important");
  }

  function scanProjectLinks() {
    if (stopped || !document.body) return;

    // Only operate on the Flow home/project listing page. Never hide content
    // inside an active project editor.
    const host = location.hostname.toLowerCase();
    const home = host === 'flow.google.com' && (location.pathname === '/' || location.pathname === '') ||
      (host === 'labs.google' || host.endsWith('.labs.google')) && LABS_HOME_RE.test(location.pathname);
    if (!home) return;

    // Measure first, hide afterwards: alternating reads and writes re-lays-out the page each time.
    const toHide = [];
    for (const link of document.querySelectorAll('a[href*="/project/"]')) {
      if (link.closest("[" + LOCK_ATTR + "]")) continue;
      if (!visible(link) || !hasProjectHref(link)) continue;
      const card = findCard(link);
      if (card && !isNewProject(card)) toHide.push(card);
    }
    for (const card of toHide) hide(card);

    // Some cards may be rendered without anchors. Detect compact repeated
    // timestamp/card controls and hide them, while explicitly preserving the
    // native New Project control.
    // Only text that looks like a card's date stamp is examined (no page-wide text reads).
    const stamped = perf ? perf.textMatches(raw => STAMP_RE.test(raw.toUpperCase()), { limit: 200, maxLen: 40 }) : [];
    for (const el of stamped) {
      if (!visible(el) || isNewProject(el) || HIDDEN.has(el)) continue;
      const t = text(el);
      if (!t || t.length > 120) continue;

      let card = el;
      for (let i = 0; i < 6 && card.parentElement; i++) {
        const parent = card.parentElement;
        if (isNewProject(parent)) break;
        const r = parent.getBoundingClientRect();
        if (r.width >= 180 && r.width <= 900 && r.height >= 80 && r.height <= 650) card = parent;
        else if (r.width > 1000 || r.height > 750) break;
        else card = parent;
      }
      if (!isNewProject(card)) hide(card);
    }
  }

  const runLock = perf ? perf.throttle(() => scanProjectLinks(), 250, { idle: false }) : null;
  function schedule() {
    if (stopped) return;
    if (runLock) { runLock(); return; } // at most 4 times a second, paused in hidden tabs
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      scanProjectLinks();
    }, 0);
  }

  const observer = new MutationObserver(schedule);

  function start() {
    if (!document.body) {
      window.setTimeout(start, 25);
      return;
    }
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"]
    });
    schedule();
  }

  const interval = perf ? perf.interval(schedule, 3000) : window.setInterval(schedule, 500);
  window.addEventListener("resize", schedule, { passive: true });
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    window.clearInterval(interval);
    observer.disconnect();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) schedule(); });

  start();
})();


/*
 * Hide Google Flow's native low-credits / "Add AI credits" banner so members
 * only see Pakflow credits and are not prompted to buy Google AI credits.
 */
(function () {
  "use strict";

  const HIDE_ATTR = "data-pakflow-credit-banner-hidden";
  const BANNER_RE = /YOU['\u2019]?RE\s+(?:RUNNING\s+LOW\s+ON|OUT\s+OF)\s+GOOGLE\s+FLOW\s+CREDITS|YOUR\s+CREDITS\s+WILL\s+RESET\s+MONTHLY|TOP\s+UP\s+TO\s+GET\s+MORE\s+NOW|\bADD\s+AI\s+CREDITS\b/i;
  const HIDDEN = new WeakSet();
  const perf = globalThis.FlowPerf;
  let stopped = false;
  let timer = null;

  function norm(el) {
    return String(el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity || 1) > 0;
  }

  function findBannerContainer(startEl) {
    if (!(startEl instanceof Element)) return null;
    if (startEl.closest("flow-by-mk-ui, #flowbymk-local-credits, #flowbymk-credit-notifications")) return null;
    let cur = startEl;
    let best = null;
    for (let depth = 0; cur && depth < 10; depth++, cur = cur.parentElement) {
      if (cur === document.body || cur === document.documentElement || cur.tagName === "MAIN") break;
      if (cur.querySelector("textarea, [contenteditable='true']")) break;
      const t = norm(cur);
      if (!t || t.length > 340) break;
      const r = cur.getBoundingClientRect();
      if (r.height > 180) break;
      if (BANNER_RE.test(t) && r.height >= 32 && r.width >= 160) {
        best = cur;
      }
    }
    return best;
  }

  function hideBanner(el) {
    if (!(el instanceof Element) || HIDDEN.has(el)) return;
    HIDDEN.add(el);
    el.setAttribute(HIDE_ATTR, "true");
    el.setAttribute("aria-hidden", "true");
    el.style.setProperty("display", "none", "important");
    el.style.setProperty("visibility", "hidden", "important");
    el.style.setProperty("pointer-events", "none", "important");
  }

  function scanCreditBanners() {
    if (stopped || !document.body) return;
    const roots = perf ? perf.roots() : [document];
    const toHide = new Set();

    for (const root of roots) {
      const candidates = perf
        ? perf.textMatches(t => BANNER_RE.test(t), { root: root === document ? document.body : root, limit: 25, maxLen: 260 })
        : root.querySelectorAll("div, section, aside, p, span, a, button");

      for (const el of candidates) {
        const raw = el.textContent;
        if (!raw || raw.length > 260 || !BANNER_RE.test(raw)) continue;
        if (el.closest("[" + HIDE_ATTR + "]") || !isVisible(el)) continue;
        const txt = norm(el);
        if (!txt || txt.length > 260 || !BANNER_RE.test(txt)) continue;
        const container = findBannerContainer(el);
        if (container) toHide.add(container);
      }
    }

    for (const banner of toHide) hideBanner(banner);
  }

  const runScan = perf ? perf.throttle(() => scanCreditBanners(), 250, { idle: false }) : null;
  function schedule() {
    if (stopped) return;
    if (runScan) { runScan(); return; }
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      scanCreditBanners();
    }, 50);
  }

  const observer = new MutationObserver(schedule);
  function start() {
    if (!document.body) {
      window.setTimeout(start, 25);
      return;
    }
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    schedule();
  }

  const interval = perf ? perf.interval(schedule, 1500) : window.setInterval(schedule, 750);
  window.addEventListener("resize", schedule, { passive: true });
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    window.clearInterval(interval);
    observer.disconnect();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) schedule(); });

  start();
})();
