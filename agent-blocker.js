// Keep Flow's Agent mode and Batch view unavailable, force standard Video & Grid mode.
(() => {
  "use strict";

  // 1. Inject instant blocking styles before HTML finishes parsing
  try {
    const styleId = "flowbymk-blocker-injected-css";
    if (!document.getElementById(styleId)) {
      const styleEl = document.createElement("style");
      styleEl.id = styleId;
      styleEl.textContent = `
        /* Hide View Settings button */
        button[aria-label*="View setting" i],
        button[aria-label*="view setting" i],
        button[title*="View setting" i],
        button[data-tooltip*="View setting" i],
        [role="button"][aria-label*="View setting" i],
        [role="button"][title*="View setting" i],
        [role="button"][data-tooltip*="View setting" i],
        [data-flowbymk-viewsettings-blocked="true"],
        [data-flowbymk-batch-blocked="true"],
        [data-flowbymk-agent-blocked="true"] {
          display: none !important;
          visibility: hidden !important;
          pointer-events: none !important;
        }
      `;
      const root = document.head || document.documentElement;
      if (root) root.appendChild(styleEl);
    }
  } catch (_) {}

  const AGENT_MARKER = "data-flowbymk-agent-blocked";
  const VIEW_SETTINGS_MARKER = "data-flowbymk-viewsettings-blocked";
  const BATCH_MARKER = "data-flowbymk-batch-blocked";

  const CONTROL = "button, [role='button'], [role='menuitem'], [role='option'], [role='tab'], [role='switch'], [role='radio']";
  const observedRoots = new WeakSet();
  const exitAttempts = new WeakMap();
  const observers = [];
  let timer = null;
  let stopped = false;

  function labelOf(control) {
    return [
      control.getAttribute("aria-label"),
      control.textContent,
      control.getAttribute("title"),
      control.getAttribute("data-tooltip")
    ].filter(Boolean).map(value => String(value).replace(/\s+/g, " ").trim().toLowerCase());
  }

  function isAgent(control) {
    if (!(control instanceof Element) || !control.matches(CONTROL)) return false;
    const labels = labelOf(control);
    return labels.some(label => /^(?:(?:use|flow|try|ai)\s+)?agent(?:ic)?(?:\s+mode)?$/i.test(label) || /\bagent(?:\s+mode)?\b/i.test(label));
  }

  function isViewSettings(control) {
    if (!(control instanceof Element) || !control.matches(CONTROL)) return false;
    if (control.getAttribute(VIEW_SETTINGS_MARKER) === "true") return true;
    const labels = labelOf(control);
    return labels.some(label => /^(?:view\s+settings?|view-settings?)$/i.test(label) || /\bview\s+settings?\b/i.test(label));
  }

  function findGridCompanion(control) {
    let container = control.parentElement;
    for (let depth = 0; container && depth < 5; depth += 1, container = container.parentElement) {
      const grid = Array.from(container.querySelectorAll(CONTROL)).find(item => item !== control &&
        labelOf(item).some(l => /^(?:grid(?:\s+view|\s+mode)?)$/i.test(l) || /^grid$/i.test(l)));
      if (grid) return grid;
    }
    return null;
  }

  function isBatchViewControl(control) {
    if (!(control instanceof Element) || !control.matches(CONTROL)) return false;
    if (control.getAttribute(BATCH_MARKER) === "true") return true;
    const labels = labelOf(control);
    const hasBatchLabel = labels.some(label => /^(?:batch(?:\s+view|\s+mode)?)$/i.test(label) || /^batch$/i.test(label));
    if (!hasBatchLabel) return false;
    return Boolean(findGridCompanion(control));
  }

  function isActive(control) {
    return ["aria-selected", "aria-checked", "aria-pressed"].some(name => control.getAttribute(name) === "true") ||
      ["active", "checked"].includes(control.getAttribute("data-state")) ||
      (typeof control.className === "string" && /\b(?:active|selected|checked|mdc-segmented-button__segment--selected|mat-button-toggle-checked)\b/i.test(control.className));
  }

  function isVideoLabel(label) {
    return /^(?:create(?:\s+video)?|video(?:\s+mode)?|standard|direct|prompt|studio)$/i.test(label) ||
      /\b(?:create\s+video|video\s+mode)\b/i.test(label) ||
      /^video$/i.test(label);
  }

  function videoControl(control) {
    let container = control.parentElement;
    for (let depth = 0; container && depth < 6; depth += 1, container = container.parentElement) {
      const video = Array.from(container.querySelectorAll(CONTROL)).find(item => item !== control &&
        !item.disabled && item.getAttribute("aria-disabled") !== "true" &&
        labelOf(item).some(isVideoLabel));
      if (video) return video;
    }
    return null;
  }

  function hasVideoWorkspace(root) {
    return Boolean(root.querySelector && (
      root.querySelector('[data-flowbymk-workflow-ready]') ||
      root.querySelector('[data-flowbymk-model-trigger]') ||
      root.querySelector('textarea, [contenteditable="true"]')
    ));
  }

  function leaveAgent(control, video) {
    if (!isActive(control)) return;
    const tries = exitAttempts.get(control) || 0;
    if (tries >= 6) return;
    exitAttempts.set(control, tries + 1);

    if (video) {
      video.click();
    } else {
      control.click();
    }

    window.setTimeout(disableControls, 50);
    window.setTimeout(disableControls, 150);
    window.setTimeout(disableControls, 300);
    window.setTimeout(disableControls, 600);
    window.setTimeout(disableControls, 1200);
  }

  function hideAndDisable(control, marker) {
    if (marker && control.getAttribute(marker) !== "true") control.setAttribute(marker, "true");
    if (control.getAttribute("aria-disabled") !== "true") control.setAttribute("aria-disabled", "true");
    if ("disabled" in control && !control.disabled) control.disabled = true;
    control.setAttribute("tabindex", "-1");
    if (control.style.getPropertyValue("display") !== "none" ||
        control.style.getPropertyPriority("display") !== "important") {
      control.style.setProperty("display", "none", "important");
    }
    control.style.setProperty("visibility", "hidden", "important");
    control.style.setProperty("pointer-events", "none", "important");
  }

  function collectRoots() {
    const roots = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of roots[index].querySelectorAll("*")) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return roots;
  }

  function disableControls() {
    timer = null;
    if (stopped || !document.documentElement) return;
    for (const root of collectRoots()) {
      if (!observedRoots.has(root)) {
        observedRoots.add(root);
        const observer = new MutationObserver(schedule);
        observer.observe(root === document ? document.documentElement : root, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ["class", "style", "disabled", "aria-disabled", "aria-selected", "aria-pressed", "aria-checked", "data-state", "aria-label", "title", "role", "data-tooltip"]
        });
        observers.push(observer);
      }

      // 1. Process Agent Mode controls
      for (const control of root.querySelectorAll(CONTROL)) {
        if (isAgent(control)) {
          const video = videoControl(control);
          leaveAgent(control, video);
          if (isActive(control)) continue;
          if (!video && !hasVideoWorkspace(root)) continue;
          hideAndDisable(control, AGENT_MARKER);
          continue;
        }

        // 2. Process View Settings controls
        if (isViewSettings(control)) {
          hideAndDisable(control, VIEW_SETTINGS_MARKER);
          continue;
        }

        // 3. Process Batch View controls
        if (isBatchViewControl(control)) {
          if (isActive(control)) {
            const grid = findGridCompanion(control);
            if (grid) {
              grid.click();
            }
          }
          hideAndDisable(control, BATCH_MARKER);
          continue;
        }
      }

      // 4. Suppress View Settings popover if rendered
      const popovers = root.querySelectorAll && root.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [role="menu"]');
      if (popovers) {
        for (const popover of popovers) {
          const text = (popover.textContent || "").toLowerCase();
          if (text.includes("view mode") && (text.includes("grid") || text.includes("batch"))) {
            const batch = Array.from(popover.querySelectorAll(CONTROL)).find(isBatchViewControl);
            if (batch && isActive(batch)) {
              const grid = findGridCompanion(batch);
              if (grid) grid.click();
            }
            if (batch) hideAndDisable(batch, BATCH_MARKER);
            popover.style.setProperty("display", "none", "important");
            popover.style.setProperty("visibility", "hidden", "important");
            popover.style.setProperty("pointer-events", "none", "important");
          }
        }
      }
    }
  }

  function schedule() {
    if (stopped || timer !== null) return;
    timer = window.setTimeout(disableControls, 0);
  }

  function block(event) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    
    // Only intercept if the target or one of its directly clicked control ancestors is blocked
    const touchesBlocked = path.some(node => {
      if (!(node instanceof Element) || !node.matches(CONTROL)) return false;
      if (isAgent(node) && !isActive(node) && (videoControl(node) || hasVideoWorkspace(node.getRootNode()))) return true;
      if (isViewSettings(node)) return true;
      if (isBatchViewControl(node)) return true;
      return false;
    });

    if (touchesBlocked) {
      if (event.cancelable) event.preventDefault();
      event.stopImmediatePropagation();
      return false;
    }
  }

  for (const name of ["pointerdown", "mousedown", "click", "keydown", "touchstart"]) {
    document.addEventListener(name, block, { capture: true, passive: false });
  }

  // Detect when user clicks "New Project" anywhere in Google Flow
  document.addEventListener("click", event => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
    const isNewProj = path.some(el => el instanceof Element && (
      (el.textContent && /\bnew\s+project\b/i.test(el.textContent)) ||
      (el.getAttribute && /\bnew\s+project\b/i.test(el.getAttribute("aria-label") || ""))
    ));
    if (isNewProj) {
      [200, 500, 1000, 1800, 2500].forEach(delay => window.setTimeout(disableControls, delay));
    }
  }, { capture: true, passive: true });

  // Handle SPA URL changes when switching to/from projects
  let lastUrl = location.href;
  function onUrlChange() {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      [200, 500, 1000, 1800, 2500].forEach(delay => window.setTimeout(disableControls, delay));
    }
  }
  window.addEventListener("popstate", onUrlChange);
  window.addEventListener("hashchange", onUrlChange);
  window.setInterval(onUrlChange, 400);

  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    observers.forEach(observer => observer.disconnect());
  });
  window.addEventListener("pageshow", event => { if (event.persisted) schedule(); });
  schedule();
})();
