// Four display choices share Flow's native Veo 3.1 Lite [Lower Priority] model.
// The menu changes only the extension's display model and its portal MK tariff.
(() => {
  "use strict";

  const host = location.hostname.toLowerCase();
  if (host !== "flow.google.com" && !host.endsWith(".flow.google.com") &&
      host !== "labs.google" && !host.endsWith(".labs.google")) return;
  if ((host === "labs.google" || host.endsWith(".labs.google")) &&
      !/^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(location.pathname)) return;

  const core = globalThis.FlowCreditsCore;
  if (!core) return;
  const TRIGGER_SELECTOR = "button, [role='button'], [role='combobox']";
  const NATIVE_ITEM_SELECTOR = "[role='menuitem'], [role='menuitemradio'], [role='option'], [role='radio'], [data-radix-collection-item]";
  const NATIVE_CHOICE_SELECTOR = `${NATIVE_ITEM_SELECTOR}, button, [role='button'], li, div, span`;
  const NATIVE_MENU_SELECTOR = "[role='menu'], [role='listbox'], [role='dialog'], [data-radix-popper-content-wrapper]";
  const CUSTOM_MENU_ID = "flowbymk-workflow-menu";
  const STYLE_ID = "flowbymk-workflow-style";
  const LITE_NAME = /\bveo\s*3(?:[.]1)?\s*[-\u2010-\u2015]?\s*lite\b/i;
  const LOWER_PRIORITY = /\blow(?:er)?\s+priority\b/i;
  const MODEL_NAME = /\bomni\s+(?:\d+(?:\.\d+)*\s+)?flash\b|\bveo\s*3(?:[.]1)?\b/i;
  const PRIORITY_ONLY = /^\s*[\[(]?low(?:er)?\s+priority[\])]?\s*$/i;
  const nativeAttempts = new WeakMap();
  const MAX_NATIVE_ATTEMPTS = 3;
  const observedRoots = new WeakSet();
  const originalLabels = new WeakMap();
  const nativeTypography = new WeakMap();
  const observers = [];
  let selectedModel = core.MODELS[0].id;
  let activeTrigger = null;
  let nativeOpening = false;
  let nativeRequested = false;
  let verifiedLite = false;
  let scanPending = false;
  let customMenu = null;
  let stopped = false;
  let openingTimer = null;
  let missingTriggerTimer = null;
  let choiceRevision = 0;
  let dispatchingNative = false;
  let pendingChoices = 0;
  let choiceSave = Promise.resolve();
  const perf = globalThis.FlowPerf;
  // Page scans are limited to one per 120 ms and paused in hidden tabs. They used to
  // run as a microtask after EVERY page change, which froze busy Flow pages.
  const runScan = perf ? perf.throttle(() => scan(), 120, { idle: false }) : null;

  // Match the supplied model-menu reference without restyling other settings.
  const STYLE_TEXT = `
    [data-flowbymk-workflow-ready='true'] {
      position: relative !important;
      color: transparent !important;
      box-sizing: border-box !important;
      height: 34px !important;
      min-height: 34px !important;
      padding: 0 12px !important;
      border: 0 !important;
      border-radius: 12px !important;
      background: linear-gradient(180deg, #292a2c, #232426) !important;
    }
    [data-flowbymk-native-model-label='true'] { color: transparent !important; }
    [data-flowbymk-workflow-ready='true'] svg,
    [data-flowbymk-workflow-ready='true'] i,
    [data-flowbymk-workflow-ready='true'] .material-icons,
    [data-flowbymk-workflow-ready='true'] [class*='symbol'] {
      color: #e8eaed !important;
    }
    [data-flowbymk-workflow-ready='true']::after {
      content: attr(data-flowbymk-display-model) !important;
      position: absolute !important;
      left: 12px !important;
      top: 50% !important;
      transform: translateY(-50%) !important;
      color: #e8eaed !important;
      font-family: var(--flowbymk-native-font-family) !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      font-style: var(--flowbymk-native-font-style) !important;
      line-height: 16px !important;
      letter-spacing: normal !important;
      text-shadow: none !important;
      white-space: nowrap !important;
      pointer-events: none !important;
    }
    [data-flowbymk-native-menu-hidden='true'],
    [data-flowbymk-priority-hidden='true'],
    [data-flowbymk-count-hidden='true'] { display: none !important; }
    #${CUSTOM_MENU_ID} {
      position: fixed !important;
      inset: auto;
      margin: 0;
      transform: none !important;
      z-index: 2147483646;
      box-sizing: border-box !important;
      min-width: 0 !important;
      max-height: calc(100vh - 16px);
      overflow-y: auto;
      pointer-events: auto;
      padding: 8px !important;
      border: 0 !important;
      border-radius: 24px !important;
      background: radial-gradient(ellipse at 100% 55%, #222325, #18191b 85%) !important;
      box-shadow: 0 8px 24px #0004, inset 0 1px 0 #ffffff05 !important;
      color: #f1f3f4 !important;
      font: 600 14px/20px Roboto, "Google Sans", Arial, sans-serif !important;
      text-shadow: none !important;
    }
    #${CUSTOM_MENU_ID}::backdrop { background: transparent; pointer-events: none; }
    #${CUSTOM_MENU_ID} button {
      display: flex !important;
      align-items: center !important;
      gap: 12px !important;
      width: 100% !important;
      height: 40px !important;
      min-height: 40px !important;
      margin: 0 !important;
      padding: 0 12px !important;
      box-sizing: border-box !important;
      border: 0 !important;
      border-radius: 16px !important;
      background: transparent !important;
      color: inherit !important;
      font: inherit !important;
      text-shadow: none !important;
      text-align: start !important;
      cursor: pointer !important;
    }
    #${CUSTOM_MENU_ID} button:is(:hover, :focus-visible, [aria-checked='true']) {
      background: linear-gradient(135deg, #343638, #3d3e40) !important;
      color: #f1f3f4 !important;
    }
    #${CUSTOM_MENU_ID} button:focus-visible { outline: 2px solid #aeb0b3; outline-offset: -2px; }
    #${CUSTOM_MENU_ID} button:focus:not(:focus-visible) { outline: none; }
    #${CUSTOM_MENU_ID} button span { font: inherit !important; color: inherit !important; text-shadow: none !important; white-space: nowrap; }
    #${CUSTOM_MENU_ID} .flowbymk-model-icon {
      display: block !important;
      flex: 0 0 24px !important;
      width: 24px !important;
      height: 24px !important;
      color: inherit !important;
      fill: none !important;
      stroke: currentColor !important;
      stroke-width: 1.8px !important;
      stroke-linecap: round !important;
      stroke-linejoin: round !important;
      pointer-events: none !important;
    }
    [data-flowbymk-count-row='true'] { display: flex !important; justify-content: center !important; }
    [data-flowbymk-count-one='true'] { flex: 0 0 auto !important; margin-inline: auto !important; }
    [data-flowbymk-count-slot='true'] { display: contents !important; }
  `;

  function textOf(element) {
    return String(element && element.textContent || "").replace(/\s+/g, " ").trim();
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

  function queryAll(roots, selector) {
    return roots.flatMap((root) => Array.from(root.querySelectorAll(selector)));
  }

  function ensureStyle(root) {
    if (root.querySelector(`#${STYLE_ID}`)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (root === document ? document.documentElement : root).appendChild(style);
  }

  function observeRoots(roots) {
    for (const root of roots) {
      if (observedRoots.has(root)) continue;
      observedRoots.add(root);
      ensureStyle(root);
      const observer = new MutationObserver(scheduleScan);
      observer.observe(root === document ? document.documentElement : root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["aria-selected", "aria-checked", "data-state", "aria-expanded", "aria-controls", "aria-describedby", "hidden", "class"]
      });
      observers.push(observer);
    }
  }

  function modelTrigger(roots) {
    const buttons = queryAll(roots, TRIGGER_SELECTOR);
    // React can replace the model name with just a priority badge. Our live
    // selector identity and accessible label survive that text change.
    return buttons.find(button => button.hasAttribute('data-flowbymk-workflow-ready') && isModelTrigger(button)) ||
      buttons.find(isModelTrigger) || null;
  }

  function isModelTrigger(button) {
    if (button.closest(`[data-flowbymk-custom-menu], ${NATIVE_ITEM_SELECTOR}`) ||
        button.hidden || button.closest('[hidden]')) return false;
    // Cheap text checks first. The costly visibility / menu checks below now run only
    // for the one or two buttons that look like the model selector, not every button.
    const text = textOf(button);
    if (text.length >= 90 || /\bvideo\b|\b720p\b|\b1080p\b/i.test(text)) return false;
    const aria = button.getAttribute('aria-label') || '';
    const looksLikeModel = button.hasAttribute('data-flowbymk-workflow-ready') || MODEL_NAME.test(text) || MODEL_NAME.test(aria);
    if (!looksLikeModel && !PRIORITY_ONLY.test(text)) return false;
    if (typeof button.checkVisibility === 'function' && !button.checkVisibility({ checkVisibilityCSS: true })) return false;
    if (nativeModelMenu(button)) return false;
    if (looksLikeModel) return true;
    let panel = button.parentElement;
    for (let depth = 0; panel && panel !== document.body && depth < 8; depth++, panel = panel.parentElement) {
      const labels = Array.from(panel.querySelectorAll(TRIGGER_SELECTOR)).map(textOf);
      if (labels.some(label => /^(?:x1|1x)$/i.test(label)) &&
          labels.some(label => /^(?:4|6|8)s$/i.test(label))) return true;
    }
    return /model/i.test(aria);
  }

  // What an ancestor looks like (settings panel? how many model rows?) is worked out once
  // per scan and remembered. Without this, every model-looking row on a busy page re-read
  // all of its ancestors' contents, which grew quadratically and froze the browser.
  let menuScanId = 0;
  const menuInfo = new WeakMap();
  const MENU_MAX_NODES = 400;
  function inspectMenu(menu) {
    const cached = menuInfo.get(menu);
    const stamp = Date.now();
    if (cached && cached.id === menuScanId && stamp - cached.at < 500) return cached;
    const info = { id: menuScanId, at: stamp, big: false, settings: false, names: 0 };
    const nodes = menu.querySelectorAll(NATIVE_CHOICE_SELECTOR);
    if (nodes.length > MENU_MAX_NODES) info.big = true; // A whole page, not a menu.
    else {
      const labels = Array.from(menu.querySelectorAll(TRIGGER_SELECTOR), textOf);
      info.settings = labels.some(label => /^(?:x1|1x)$/i.test(label)) ||
        (labels.some(label => /\bImage\b/i.test(label)) && labels.some(label => /\bVideo\b/i.test(label)));
      if (!info.settings) {
        const names = new Set();
        for (const option of nodes) {
          if (option.hasAttribute('aria-haspopup') || option.hasAttribute('data-flowbymk-workflow-ready')) continue;
          const label = textOf(option);
          if (label.length > 90 || !MODEL_NAME.test(label)) continue;
          if (option.closest('[data-flowbymk-custom-menu]')) continue;
          if (Array.from(option.children).some(child => MODEL_NAME.test(textOf(child)))) continue;
          names.add(label);
        }
        info.names = names.size;
      }
    }
    menuInfo.set(menu, info);
    return info;
  }

  function nativeModelMenu(item) {
    // New Flow menus also use plain buttons and generic popover containers.
    // Do not mistake their rows for the model selector or hide its settings.
    let menu = item.parentElement;
    for (let depth = 0; menu && menu !== document.body && menu !== document.documentElement && depth < 6;
         depth++, menu = menu.parentElement) {
      if (menu.matches('[data-flowbymk-custom-menu]') || (activeTrigger && menu.contains(activeTrigger))) return null;
      const info = inspectMenu(menu);
      if (info.big || info.settings) return null;
      if (info.names >= 2) {
        const owner = menu.closest(NATIVE_MENU_SELECTOR);
        return owner && activeTrigger && !owner.contains(activeTrigger) ? owner : menu;
      }
    }
    return null;
  }

  // Rows that could be a model choice. Reading the text of every div on the page was
  // the slowest thing the extension did, so start from the few text fragments that look
  // like a model name and look only at the elements around them.
  const MODEL_HINT = /omni|veo|flash|lite|priority/i;
  function choicePool(roots) {
    const pool = new Set(queryAll(roots, `${NATIVE_ITEM_SELECTOR}, button, [role='button']`));
    if (!perf) { for (const element of queryAll(roots, NATIVE_CHOICE_SELECTOR)) pool.add(element); return pool; }
    for (const root of roots) {
      const start = root === document ? document.body : root;
      for (const element of perf.textMatches(text => MODEL_HINT.test(text), { root: start, limit: 600, maxLen: 120 })) {
        let node = element;
        for (let depth = 0; node && depth < 4 && node !== document.body; depth++, node = node.parentElement) {
          if (node.matches(NATIVE_CHOICE_SELECTOR)) pool.add(node);
        }
      }
    }
    return pool;
  }

  // Computed once per scan: both the option lookup and the menu hider need the list.
  let candidateMemo = { id: -1, list: [] };
  function nativeChoiceCandidates(roots) {
    if (candidateMemo.id === menuScanId && Date.now() - candidateMemo.at < 500) return candidateMemo.list;
    const list = computeChoiceCandidates(roots);
    candidateMemo = { id: menuScanId, at: Date.now(), list };
    return list;
  }
  function computeChoiceCandidates(roots) {
    return Array.from(choicePool(roots)).filter(item => {
      if (item === activeTrigger || item.closest('[data-flowbymk-custom-menu]')) return false;
      const label = textOf(item);
      if (label.length > 90 || !MODEL_NAME.test(label) && !PRIORITY_ONLY.test(label)) return false;
      return !Array.from(item.children).some(child =>
        MODEL_NAME.test(textOf(child)) || PRIORITY_ONLY.test(textOf(child)));
    });
  }

  function nativeLiteOption(roots) {
    return nativeChoiceCandidates(roots).find((item) => {
      const label = textOf(item);
      if (!((LITE_NAME.test(label) && LOWER_PRIORITY.test(label)) || PRIORITY_ONLY.test(label))) return false;
      const menu = nativeModelMenu(item);
      const owner = item.closest(NATIVE_MENU_SELECTOR);
      const controlled = (activeTrigger?.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)
        .some(id => roots.some(root => root.getElementById?.(id)?.contains(item)));
      if (!menu && !controlled && (!owner || owner.contains(activeTrigger))) return false;
      return !item.disabled && item.getAttribute('aria-disabled') !== 'true' &&
        !item.closest('[aria-disabled="true"]');
    }) || null;
  }

  function nativeLiteSelected(trigger) {
    const label = textOf(trigger);
    return (LITE_NAME.test(label) && LOWER_PRIORITY.test(label)) || PRIORITY_ONLY.test(label);
  }

  function hideNativeModelMenus(roots) {
    // Hide only the actual model list. Its outer settings popover also holds
    // aspect ratio, duration and output count and must remain visible.
    for (const id of (activeTrigger?.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)) {
      const menu = roots.map(root => root.getElementById?.(id)).find(Boolean);
      if (menu?.matches(NATIVE_MENU_SELECTOR) && !menu.contains(activeTrigger)) {
        menu.setAttribute('data-flowbymk-native-menu-hidden', 'true');
      }
    }
    for (const id of (activeTrigger?.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)) {
      const tooltip = roots.map(root => root.getElementById?.(id)).find(Boolean);
      if (tooltip?.matches('[role="tooltip"]') && LOWER_PRIORITY.test(textOf(tooltip))) {
        tooltip.setAttribute('data-flowbymk-priority-hidden', 'true');
      }
    }
    for (const item of nativeChoiceCandidates(roots)) {
      const menu = nativeModelMenu(item);
      if (menu && !(activeTrigger && menu.contains(activeTrigger))) {
        menu.setAttribute('data-flowbymk-native-menu-hidden', 'true');
        continue;
      }
      if (PRIORITY_ONLY.test(textOf(item)) ||
          (LITE_NAME.test(textOf(item)) && LOWER_PRIORITY.test(textOf(item)))) {
        const owner = item.closest(NATIVE_MENU_SELECTOR);
        if (owner && !owner.contains(activeTrigger) &&
            !Array.from(owner.querySelectorAll(TRIGGER_SELECTOR)).some(control =>
              /^(?:x1|1x|4s|6s|8s)$/i.test(textOf(control)))) {
          owner.setAttribute("data-flowbymk-native-menu-hidden", "true");
        }
        continue;
      }
    }
  }

  function closeCustomMenu() {
    window.clearTimeout(missingTriggerTimer);
    missingTriggerTimer = null;
    const wasOpen = Boolean(customMenu);
    if (customMenu) customMenu.remove();
    customMenu = null;
    if (wasOpen && activeTrigger?.getAttribute("aria-expanded") === "true") {
      activeTrigger.setAttribute("aria-expanded", "false");
    }
  }

  function hidePriorityLabels(roots) {
    // Some Flow layouts place this badge beside the selector. Keep the native
    // option text intact for its handler, and limit cleanup to model settings.
    const priorityOnly = PRIORITY_ONLY;
    for (const label of queryAll(roots, '[data-flowbymk-priority-hidden]')) {
      if (!priorityOnly.test(textOf(label)) &&
          !(label.matches('[role="tooltip"]') && LOWER_PRIORITY.test(textOf(label)))) {
        label.removeAttribute('data-flowbymk-priority-hidden');
      }
    }
    const labels = new Set();
    if (perf) {
      for (const root of roots) {
        const start = root === document ? document.body : root;
        for (const element of perf.textMatches(text => /priority/i.test(text), { root: start, limit: 60 })) {
          for (let node = element, depth = 0; node && depth < 4 && node !== document.body; depth++, node = node.parentElement) {
            if (!priorityOnly.test(textOf(node))) break; // only the label and wrappers that hold nothing else
            if (node.matches('span, small, div, p')) labels.add(node);
          }
        }
      }
    } else for (const element of queryAll(roots, 'span, small, div, p')) labels.add(element);
    for (const label of labels) {
      if (!priorityOnly.test(textOf(label)) ||
          label.querySelector(TRIGGER_SELECTOR) || label.closest('[data-flowbymk-custom-menu]')) continue;
      if (label.closest('[data-flowbymk-settings-panel], [data-flowbymk-native-menu-hidden]') ||
          (activeTrigger && activeTrigger.contains(label))) {
        label.setAttribute('data-flowbymk-priority-hidden', 'true');
      }
    }
  }

  const TYPOGRAPHY = ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
    'letter-spacing', 'color', 'text-shadow'];
  const VISUAL = [...TYPOGRAPHY, 'background-color', 'background-image', 'border-top', 'border-right',
    'border-bottom', 'border-left', 'border-radius', 'box-shadow', 'padding-top', 'padding-right',
    'padding-bottom', 'padding-left', 'min-height'];

  function appearanceOf(element) {
    const style = window.getComputedStyle(element);
    return Object.fromEntries(VISUAL.map(property => [property, style.getPropertyValue(property)]));
  }

  function nativeLabel(element) {
    return Array.from(element.querySelectorAll('span, div, p')).find(label =>
      (MODEL_NAME.test(textOf(label)) || PRIORITY_ONLY.test(textOf(label))) &&
      !Array.from(label.children).some(child => MODEL_NAME.test(textOf(child)))) || element;
  }

  function setDisplay(trigger) {
    const model = core.modelById(selectedModel);
    if (!nativeTypography.has(trigger)) {
      // React can clone an already decorated selector. Read its real styles,
      // rather than inheriting our transparent label color from that clone.
      trigger.removeAttribute('data-flowbymk-workflow-ready');
      for (const label of trigger.querySelectorAll('[data-flowbymk-native-model-label]')) {
        label.removeAttribute('data-flowbymk-native-model-label');
      }
      const label = nativeLabel(trigger);
      const typography = appearanceOf(label);
      nativeTypography.set(trigger, typography);
      for (const property of TYPOGRAPHY) {
        trigger.style.setProperty(`--flowbymk-native-${property}`, typography[property]);
      }
      const box = trigger.getBoundingClientRect();
      const labelBox = label.getBoundingClientRect();
      const left = label !== trigger && labelBox.width ? `${Math.max(0, labelBox.left - box.left)}px`
        : window.getComputedStyle(trigger).paddingLeft || '0px';
      trigger.style.setProperty('--flowbymk-native-label-left', left);
    }
    for (const label of trigger.querySelectorAll('span, div, p')) {
      if ((MODEL_NAME.test(textOf(label)) || PRIORITY_ONLY.test(textOf(label))) &&
          !Array.from(label.children).some(child => MODEL_NAME.test(textOf(child)))) {
        label.setAttribute('data-flowbymk-native-model-label', 'true');
      }
    }
    if (!originalLabels.has(trigger)) originalLabels.set(trigger, trigger.getAttribute('aria-label'));
    trigger.removeAttribute("data-flowbymk-workflow-unavailable");
    trigger.setAttribute("data-flowbymk-workflow-ready", "true");
    trigger.setAttribute("data-flowbymk-display-model", model.label);
    trigger.setAttribute("title", model.label);
    trigger.setAttribute("aria-label", model.label);
  }

  function refreshSelection() {
    if (activeTrigger) setDisplay(activeTrigger);
    for (const button of customMenu?.querySelectorAll('button[data-model]') || []) {
      button.setAttribute('aria-checked', String(button.dataset.model === selectedModel));
    }
  }

  function selectNativeLite(option) {
    nativeOpening = false;
    nativeRequested = false;
    window.clearTimeout(openingTimer);
    dispatchingNative = true;
    const focused = customMenu?.contains(document.activeElement) ? document.activeElement : null;
    try { option.click(); } finally { dispatchingNative = false; }
    verifiedLite = Boolean(activeTrigger && nativeLiteSelected(activeTrigger));
    if (customMenu && activeTrigger) activeTrigger.setAttribute('aria-expanded', 'true');
    if (focused?.isConnected) focused.focus();
    window.setTimeout(scheduleScan, 150);
  }

  function clearDisplay(trigger) {
    if (!trigger) return;
    if (trigger.getAttribute('aria-label') === trigger.getAttribute('data-flowbymk-display-model')) {
      const original = originalLabels.get(trigger);
      if (original == null) trigger.removeAttribute('aria-label');
      else trigger.setAttribute('aria-label', original);
    }
    originalLabels.delete(trigger);
    for (const label of trigger.querySelectorAll('[data-flowbymk-native-model-label]')) label.removeAttribute('data-flowbymk-native-model-label');
    if (trigger.getAttribute("title") === trigger.getAttribute("data-flowbymk-display-model")) trigger.removeAttribute("title");
    trigger.removeAttribute("data-flowbymk-workflow-ready");
    trigger.removeAttribute("data-flowbymk-display-model");
    trigger.removeAttribute("data-flowbymk-workflow-unavailable");
    if (trigger.getAttribute("title")?.endsWith("display; Veo 3.1 Lite processing")) {
      trigger.removeAttribute("title");
    }
  }

  let instantPending = false;
  function scheduleScan() {
    if (stopped) return;
    // While the model menu is being opened the scan must stay instant, or Google's own
    // list would flash on screen before we hide it. Otherwise it is throttled.
    if (runScan && !nativeOpening && !nativeRequested && !customMenu) { scanPending = true; runScan(); return; }
    if (instantPending) return;
    instantPending = true;
    scanPending = true;
    window.queueMicrotask(() => { instantPending = false; scan(); });
  }

  const settingsChecked = new WeakMap();

  function decorateSettings(trigger) {
    // Mark the scope for badge cleanup, without restyling native settings.
    // Once the panel is marked (or was checked a moment ago) there is nothing to do.
    if (!trigger || trigger.closest('[data-flowbymk-settings-panel]')) return;
    if (Date.now() - (settingsChecked.get(trigger) || 0) < 1500) return;
    settingsChecked.set(trigger, Date.now());
    let panel = trigger?.parentElement;
    for (let depth = 0; panel && depth < 8; depth++, panel = panel.parentElement) {
      const labels = Array.from(panel.querySelectorAll(TRIGGER_SELECTOR))
        .filter(item => !item.closest('[data-flowbymk-custom-menu]')).map(textOf);
      if (labels.some(label => /\bImage\b/i.test(label)) && labels.some(label => /\bVideo\b/i.test(label)) &&
          labels.some(label => /^(?:x1|1x)$/i.test(label))) {
        panel.setAttribute('data-flowbymk-settings-panel', 'true');
        return;
      }
    }
  }

  function scan() {
    scanPending = false;
    if (stopped) return;
    menuScanId++;
    const roots = collectRoots();
    observeRoots(roots);
    const trigger = modelTrigger(roots);

    if (activeTrigger && activeTrigger !== trigger) {
      clearDisplay(activeTrigger);
      verifiedLite = false;
      nativeRequested = false;
      nativeOpening = false;
      window.clearTimeout(openingTimer);
    }
    activeTrigger = trigger;
    const liteOption = nativeLiteOption(roots);
    if (trigger) {
      window.clearTimeout(missingTriggerTimer);
      missingTriggerTimer = null;
    }
    hideNativeModelMenus(roots);
    if (trigger) setDisplay(trigger);
    decorateSettings(trigger);
    hidePriorityLabels(roots);
    if (customMenu && !customMenu.isConnected) customMenu = null;
    if (customMenu && trigger) positionMenu(trigger);

    if (trigger && nativeLiteSelected(trigger)) {
      verifiedLite = true;
      nativeAttempts.delete(trigger);
      nativeOpening = false;
      nativeRequested = false;
      window.clearTimeout(openingTimer);
      return;
    }
    verifiedLite = false;
    if (!trigger) {
      // Keep the open list through a short React unmount/remount gap.
      if (customMenu && !missingTriggerTimer) {
        missingTriggerTimer = window.setTimeout(() => {
          missingTriggerTimer = null;
          if (!activeTrigger) closeCustomMenu();
        }, 250);
      }
      return;
    }

    if (nativeOpening && liteOption) {
      selectNativeLite(liteOption);
      scheduleScan();
      return;
    }

    // Flow checks its selected native model before enabling the prompt. Route
    // it to the included model as soon as the video selector is mounted.
    // Flow can replace the menu while its first selection is being applied.
    // Retry a bounded number of times until the real selector confirms Lite.
    const attempts = nativeAttempts.get(trigger);
    if (!nativeOpening && !nativeRequested &&
        (!attempts || (attempts.count < MAX_NATIVE_ATTEMPTS && Date.now() >= attempts.nextRetryAt))) {
      nativeRequested = true;
    }
    if (nativeRequested && !nativeOpening) {
      nativeRequested = false;
      nativeOpening = true;
      const count = Math.min((attempts?.count || 0) + 1, MAX_NATIVE_ATTEMPTS);
      nativeAttempts.set(trigger, { count, nextRetryAt: Date.now() + 1200 * count });
      if (liteOption) {
        selectNativeLite(liteOption);
      } else {
        // Radix controls can open on pointerdown instead of click.
        dispatchingNative = true;
        try {
          // aria-expanded also describes our custom menu. Do not mistake it
          // for an already-open native list when using the click fallback.
          if (customMenu) trigger.setAttribute('aria-expanded', 'false');
          if (typeof PointerEvent === "function") {
            trigger.dispatchEvent(new PointerEvent("pointerdown", {
              bubbles: true, composed: true, cancelable: true, button: 0, isPrimary: true, pointerType: "mouse"
            }));
          }
          if (trigger.getAttribute('aria-expanded') !== 'true' && trigger.getAttribute('data-state') !== 'open') trigger.click();
        } finally {
          dispatchingNative = false;
          hideNativeModelMenus(roots);
          if (customMenu) trigger.setAttribute('aria-expanded', 'true');
        }
        openingTimer = window.setTimeout(() => {
          nativeOpening = false;
          // An Escape bubbles through Flow's nested layers and can dismiss
          // the entire settings panel. A timeout only ends initialization.
        }, 4500);
      }
      scheduleScan();
    }
  }

  function showCustomMenu(trigger) {
    if (customMenu) { closeCustomMenu(); return; }
    if (!nativeOpening && !verifiedLite) nativeRequested = true;
    scheduleScan();
    const menu = document.createElement("div");
    menu.id = CUSTOM_MENU_ID;
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-flowbymk-custom-menu", "true");
    menu.setAttribute("aria-label", "Flow display model");

    for (const model of core.MODELS) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitemradio");
      button.setAttribute("aria-checked", String(model.id === selectedModel));
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.classList.add('flowbymk-model-icon');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('focusable', 'false');
      icon.innerHTML = '<path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>';
      const label = document.createElement("span");
      label.textContent = model.label;
      button.append(icon, label);
      button.dataset.model = model.id;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        selectedModel = model.id;
        choiceRevision += 1;
        refreshSelection();
        window.dispatchEvent(new CustomEvent('flowbymk-model-selected', { detail: { model: model.id } }));
        closeCustomMenu();
        activeTrigger?.focus({ preventScroll: true });
        if (!verifiedLite && activeTrigger) nativeAttempts.delete(activeTrigger);
        pendingChoices += 1;
        // Keep storage acknowledgements for earlier clicks from undoing the
        // latest choice while the background worker finishes saving it.
        choiceSave = choiceSave.then(async () => {
          try {
            const result = await chrome.runtime.sendMessage({ type: "SET_DISPLAY_MODEL", model: model.id });
            if (!result?.success) throw new Error(result?.error || "Could not save model selection.");
          } catch (error) {
            console.warn("FlowbyAura model selection:", error);
          } finally {
            pendingChoices -= 1;
          }
        });
        scheduleScan();
      });
      menu.appendChild(button);
    }

    // Stay inside Flow's focus trap when the selector is in its settings panel.
    const panel = trigger.closest("[role='dialog'], [role='menu'], [data-radix-popper-content-wrapper]");
    const parent = panel || (trigger.getRootNode() instanceof ShadowRoot ? trigger.getRootNode() : document.body || document.documentElement);
    parent.appendChild(menu);
    customMenu = menu;
    // A high z-index cannot escape a transformed/clipped settings panel or
    // cover a native top-layer popover. Keep the focus-trap ancestry but lift
    // this list into Chrome's top layer with viewport-relative coordinates.
    if (typeof menu.showPopover === "function") {
      menu.setAttribute("popover", "manual");
      menu.showPopover();
    }
    for (const name of ["pointerdown", "mousedown", "click"]) {
      menu.addEventListener(name, event => event.stopPropagation());
    }
    positionMenu(trigger);
    trigger.setAttribute("aria-expanded", "true");
    menu.querySelector("[aria-checked='true']")?.focus();
  }

  function positionMenu(trigger) {
    if (!customMenu) return;
    const rectangle = trigger.getBoundingClientRect();
    const width = Math.min(window.innerWidth - 16, Math.max(0, rectangle.width || trigger.parentElement?.getBoundingClientRect().width || 280));
    customMenu.style.width = `${width}px`;
    const height = customMenu.getBoundingClientRect().height || 176;
    const above = rectangle.top - height - 4;
    const top = above >= 8 ? above : rectangle.bottom + 4;
    customMenu.style.top = `${Math.max(8, Math.min(window.innerHeight - height - 8, top))}px`;
    customMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, rectangle.left))}px`;
  }

  function triggerInEvent(event) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    return path.find((node) => node instanceof Element && node.matches(TRIGGER_SELECTOR)) || null;
  }

  function blockNativeOpen(event) {
    const trigger = triggerInEvent(event);
    if (!trigger || dispatchingNative || !isModelTrigger(trigger)) return false;
    // Resolve the live element on the event, including React replacements that
    // arrived between the observer scan and this click.
    activeTrigger = trigger;
    setDisplay(trigger);
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    return true;
  }

  for (const name of ["pointerdown", "mousedown", "touchstart"]) {
    window.addEventListener(name, blockNativeOpen, { capture: true, passive: false });
  }
  window.addEventListener("click", (event) => {
    if (dispatchingNative) return;
    if (blockNativeOpen(event)) showCustomMenu(activeTrigger);
    else if (customMenu && !event.composedPath().includes(customMenu)) closeCustomMenu();
  }, { capture: true, passive: false });
  window.addEventListener("keydown", (event) => {
    if (dispatchingNative) return;
    if (customMenu && customMenu.contains(event.target)) {
      const items = Array.from(customMenu.querySelectorAll("button"));
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const current = items.indexOf(event.target);
        const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
          (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
        items[index].focus();
        return;
      }
      if (["Enter", " "].includes(event.key)) {
        event.preventDefault(); event.stopImmediatePropagation(); event.target.click(); return;
      }
    }
    if (event.key === "Escape" && customMenu) {
      event.preventDefault(); event.stopImmediatePropagation(); closeCustomMenu(); activeTrigger?.focus(); return;
    }
    if (!["Enter", " ", "ArrowDown"].includes(event.key)) return;
    if (blockNativeOpen(event)) showCustomMenu(activeTrigger);
  }, { capture: true, passive: false });

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.displayModel) {
        if (pendingChoices) return;
        selectedModel = core.modelById(changes.displayModel.newValue).id;
        choiceRevision += 1;
        refreshSelection();
      }
    });
  }
  const initialRevision = choiceRevision;
  // Model persistence must work even when the portal/credits API is offline.
  const initialSelection = chrome.storage?.local?.get
    ? chrome.storage.local.get('displayModel').then(saved => ({ success: true, selectedModel: saved.displayModel }))
    : chrome.runtime.sendMessage({ type: "GET_CREDITS" });
  initialSelection.then((result) => {
    if (result?.success) {
      if (choiceRevision === initialRevision) selectedModel = core.modelById(result.selectedModel).id;
      refreshSelection();
    }
  }).catch(() => {});

  function start() {
    if (!document.documentElement) { window.setTimeout(start, 25); return; }
    const interval = perf ? perf.interval(scheduleScan, 3000) : window.setInterval(scheduleScan, 2000);
    window.addEventListener("pagehide", event => {
      if (event.persisted) { closeCustomMenu(); return; }
      window.clearInterval(interval);
      window.clearTimeout(openingTimer);
      stopped = true;
      for (const observer of observers) observer.disconnect();
      closeCustomMenu();
    });
    scheduleScan();
  }
  window.addEventListener("pageshow", event => { if (event.persisted) scheduleScan(); });
  window.addEventListener("resize", () => { if (customMenu && activeTrigger) positionMenu(activeTrigger); });
  window.addEventListener("scroll", () => { if (customMenu && activeTrigger) positionMenu(activeTrigger); }, true);
  start();
})();

// Use Flow's real segmented controls. A cosmetic x1 badge cannot change the
// number of outputs sent to Google, so never rewrite the settings summary.
(() => {
  "use strict";
  const host = location.hostname.toLowerCase();
  if (host !== "flow.google.com" && !host.endsWith(".flow.google.com") &&
      host !== "labs.google" && !host.endsWith(".labs.google")) return;
  if (host.includes("labs.google") && !/^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*\/)?tools\/flow(?:\/|$)/i.test(location.pathname)) return;

  const CONTROL = "button, [role='button'], [role='radio'], [role='tab']";
  const groups = new WeakMap();
  const observed = new WeakSet();
  const observers = [];
  const perf = globalThis.FlowPerf;
  let pending = false;
  let stopped = false;
  let adjusting = false;
  let confirmed = false;
  const runCount = perf ? perf.throttle(() => scan(), 200, { idle: false }) : null;

  function text(control) {
    return String(control.textContent || "").replace(/\b(?:lock|lock_outline)\b/g, "").replace(/\s+/g, " ").trim();
  }
  function setting(control) {
    if (control.closest("[data-flowbymk-custom-menu]")) return null;
    // These labels are all short ("x1", "4s", "2 videos"); skip long ones without parsing.
    const labels = [];
    if (String(control.textContent || "").length <= 48) labels.push(text(control));
    const aria = control.getAttribute("aria-label") || "";
    if (aria && aria.length <= 48) labels.push(aria);
    for (const label of labels) {
      const count = label.match(/^(?:x\s*([1-4])|([1-4])\s*x|([1-4])\s*(?:videos?|outputs?))$/i);
      if (count) return { kind: "count", value: Number(count[1] || count[2] || count[3]) };
      const duration = label.match(/^(4|6|8)\s*(?:s|sec(?:onds?)?)$/i);
      if (duration) return { kind: "duration", value: Number(duration[1]) };
    }
    return null;
  }
  function active(control) {
    return ["aria-selected", "aria-checked", "aria-pressed"].some(name => control.getAttribute(name) === "true") ||
      ["active", "checked", "on"].includes(control.getAttribute("data-state"));
  }
  function roots() {
    if (perf) return perf.roots();
    const result = [document];
    for (let i = 0; i < result.length; i++) {
      for (const element of result[i].querySelectorAll("*")) if (element.shadowRoot) result.push(element.shadowRoot);
    }
    return result;
  }
  function groupFor(control, kind) {
    let parent = control.parentElement;
    for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
      const items = Array.from(parent.querySelectorAll(CONTROL)).filter(item => setting(item)?.kind === kind);
      if (new Set(items.map(item => setting(item).value)).size >= 2) return { parent, items };
    }
    return null;
  }
  function schedule() {
    if (pending || stopped) return;
    pending = true;
    if (runCount) runCount(); else window.queueMicrotask(scan);
  }
  function scan() {
    pending = false;
    if (stopped || !document.documentElement) return;
    let countReady = false;
    for (const root of roots()) {
      if (!observed.has(root)) {
        observed.add(root);
        const observer = new MutationObserver(schedule);
        observer.observe(root === document ? document.documentElement : root, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ["aria-selected", "aria-checked", "aria-pressed", "data-state", "class", "hidden"]
        });
        observers.push(observer);
      }
      const handled = new Map();
      for (const control of root.querySelectorAll(CONTROL)) {
        if (control.closest("[hidden]")) continue;
        const choice = setting(control);
        if (!choice) continue;
        // Restore duration controls marked by the old x1/8s lock. Duration is
        // selected through Flow's native handler and is never forced to 8s.
        if (choice.kind === "duration") {
          if (control.getAttribute("data-flowbymk-fixed-setting") === "true") {
            control.removeAttribute("data-flowbymk-fixed-setting");
            control.removeAttribute("aria-disabled");
            control.removeAttribute("title");
          }
          continue;
        }
        const group = groupFor(control, choice.kind);
        if (!group || handled.get(group.parent)?.has(choice.kind)) continue;
        if (!handled.has(group.parent)) handled.set(group.parent, new Set());
        handled.get(group.parent).add(choice.kind);
        const desired = 1;
        const target = group.items.find(item => setting(item).value === desired);
        if (!target || target.disabled || target.getAttribute("aria-disabled") === "true") continue;
        group.parent.setAttribute('data-flowbymk-count-row', 'true');
        target.setAttribute('data-flowbymk-count-one', 'true');
        for (const item of group.items) {
          let slot = item;
          while (slot.parentElement && slot.parentElement !== group.parent &&
                 !group.items.some(other => other !== item && slot.parentElement.contains(other)) &&
                 Array.from(slot.parentElement.querySelectorAll(CONTROL)).every(other => other === item)) {
            slot = slot.parentElement;
          }
          if (item === target) {
            if (slot !== target) slot.setAttribute('data-flowbymk-count-slot', 'true');
          } else {
            slot.setAttribute('data-flowbymk-count-hidden', 'true');
            slot.setAttribute('aria-hidden', 'true');
            if (slot.style.getPropertyValue('display') !== 'none') slot.style.setProperty('display', 'none', 'important');
          }
        }
        const selected = group.items.find(active);
        const saved = groups.get(group.parent) || {};
        const previous = saved[choice.kind];
        const signature = () => `${target.className}|${target.getAttribute("style") || ""}`;
        // Controls without ARIA state still receive one native click when
        // mounted. React replacing that row or selecting another value resets it.
        if ((selected && selected !== target) || (!selected &&
            (previous?.target !== target || previous.signature !== signature()))) {
          adjusting = true;
          target.click();
          adjusting = false;
          saved[choice.kind] = { target, signature: signature() };
          groups.set(group.parent, saved);
        }
        const after = group.items.find(active);
        const ready = after ? after === target : groups.get(group.parent)?.[choice.kind]?.target === target;
        countReady ||= ready;
        for (const item of group.items) {
          if (item === target) continue;
          if (item.style.getPropertyValue("display") !== "none" || item.style.getPropertyPriority("display") !== "important") {
            item.style.setProperty("display", "none", "important");
          }
          if (item.getAttribute("data-flowbymk-fixed-setting") !== "true") {
            item.setAttribute("data-flowbymk-fixed-setting", "true");
            item.setAttribute("aria-disabled", "true");
            item.setAttribute("aria-hidden", "true");
            item.tabIndex = -1;
            item.title = "FlowbyAura uses one video";
          }
        }
      }
    }
    if (countReady) confirmed = true;
  }
  function summaries() {
    return roots().flatMap(root => Array.from(root.querySelectorAll(CONTROL))).filter(control => {
      const label = `${text(control)} ${control.getAttribute("aria-label") || ""}`;
      return !control.closest("[data-flowbymk-custom-menu], [hidden]") &&
        /\bvideo\b/i.test(label) && /(?:\b[468]\s*s\b|\bx\s*[1-4]\b|\b[1-4]\s*x\b)/i.test(label);
    });
  }
  function safe() {
    const buttons = summaries();
    if (buttons.length) return buttons.every(control => {
      const label = `${text(control)} ${control.getAttribute("aria-label") || ""}`;
      const count = label.match(/\bx\s*([1-4])\b|\b([1-4])\s*x\b/i);
      const duration = label.match(/\b([468])\s*s\b/i);
      return count && Number(count[1] || count[2]) === 1 && duration && [4, 6, 8].includes(Number(duration[1]));
    });
    return confirmed;
  }
  function generate(control) {
    if (!control || control.hasAttribute("aria-haspopup") ||
        control.closest("[data-flowbymk-custom-menu], [role='menu'], [role='listbox'], [role='tablist']")) return false;
    const label = `${text(control)} ${control.getAttribute("aria-label") || ""}`;
    return !/\b(new|project|download|upscale)\b/i.test(label) &&
      (/\b(generate|create)\b/i.test(label) ||
       (/\b(arrow_forward|arrow_upward|send)\b/i.test(label) &&
        Boolean(control.closest("form") || document.querySelector("textarea, [contenteditable='true']"))));
  }
  function guard(event) {
    if (adjusting) return;
    if (event.type === "keydown" && !["Enter", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const path = event.composedPath();
    const control = path.find(node => node instanceof Element && node.matches(CONTROL));
    if (control?.getAttribute("data-flowbymk-fixed-setting") === "true") {
      event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    const promptSubmit = event.type === "keydown" && event.key === "Enter" && !event.shiftKey && !event.isComposing &&
      path.some(node => node instanceof Element && node.matches("textarea, [contenteditable='true']"));
    if (event.type !== "click" && !promptSubmit && !(event.type === "keydown" && ["Enter", " "].includes(event.key) && generate(control))) return;
    if (!promptSubmit && !generate(control)) return;
    // Check before changing anything: React's state update is asynchronous.
    // Never replay a blocked Generate click; that can submit twice.
    if (safe()) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const summary = summaries().find(button => button.hasAttribute("aria-haspopup"));
    if (summary) summary.click();
    scan();
    let note = document.getElementById("flowbymk-video-settings-note");
    if (!note) {
      note = document.createElement("div");
      note.id = "flowbymk-video-settings-note";
      note.setAttribute("role", "status");
      note.style.cssText = "position:fixed;bottom:72px;left:16px;z-index:2147483647;padding:10px 14px;border-radius:12px;background:#242424;color:white;font:13px Arial;pointer-events:none";
      (document.body || document.documentElement).appendChild(note);
    }
    note.textContent = "Video settings: use x1 and 4s, 6s or 8s, then Generate.";
    window.setTimeout(() => note.remove(), 4000);
  }
  for (const name of ["pointerdown", "mousedown", "click", "keydown"]) {
    window.addEventListener(name, guard, { capture: true, passive: false });
  }
  const interval = perf ? perf.interval(schedule, 3000) : window.setInterval(schedule, 750);
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    window.clearInterval(interval);
    observers.forEach(observer => observer.disconnect());
  });
  window.addEventListener("pageshow", event => { if (event.persisted) schedule(); });
  schedule();
})();
