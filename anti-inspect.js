// Anti-DevTools & Cookie Extraction Shield for FlowByMK
(() => {
  "use strict";

  // 1. Block DevTools keyboard shortcuts
  const blockedKeyCodes = new Set([
    "F12",
    "KeyI", // Ctrl+Shift+I
    "KeyJ", // Ctrl+Shift+J
    "KeyC", // Ctrl+Shift+C
    "KeyU"  // Ctrl+U (View Source)
  ]);

  window.addEventListener(
    "keydown",
    (event) => {
      const isCtrlOrMeta = event.ctrlKey || event.metaKey;
      const isShift = event.shiftKey;

      if (event.code === "F12" || (isCtrlOrMeta && isShift && (event.code === "KeyI" || event.code === "KeyJ" || event.code === "KeyC")) || (isCtrlOrMeta && event.code === "KeyU")) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return false;
      }
    },
    { capture: true, passive: false }
  );

  // 2. Block Right-Click Context Menu on Flow
  window.addEventListener(
    "contextmenu",
    (event) => {
      // Allow right-click only inside text inputs or textareas so typing is unaffected
      const target = event.target;
      const isInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (!isInput) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true, passive: false }
  );

  // 3. Clear console to suppress sensitive debug traces
  if (typeof console !== "undefined") {
    try {
      const noop = () => {};
      const originalClear = console.clear || noop;
      // Periodic console cleanup
      setInterval(() => {
        try { originalClear.call(console); } catch (_) {}
      }, 5000);
    } catch (_) {}
  }
})();
