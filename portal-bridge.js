(() => {
  'use strict';
  if (globalThis.__flowByMkBridgeStarted) return;
  globalThis.__flowByMkBridgeStarted = true;
  let lastConnectedBase = '';

  function connect() {
    const bridge = document.getElementById('mhubx-auth-bridge');
    if (!bridge || bridge.dataset.loggedIn !== '1') {
      lastConnectedBase = '';
      return;
    }
    let base;
    try {
      base = new URL(bridge.dataset.baseUrl || location.origin);
      if (base.origin !== location.origin) return;
    } catch (_) { return; }
    const portalBase = base.href.replace(/\/$/, '');
    if (portalBase !== lastConnectedBase) {
      lastConnectedBase = portalBase;
      chrome.runtime.sendMessage({ type: 'PORTAL_DISCOVERED', portalBase }).catch(() => {});
    }
    if (!document.getElementById('mhubx-extension-ready')) {
      const marker = document.createElement('span');
      marker.id = 'mhubx-extension-ready';
      marker.hidden = true;
      document.documentElement.appendChild(marker);
    }
  }

  window.addEventListener('mhubx_portal_ping', () => {
    if (document.getElementById('mhubx-auth-bridge')) {
      window.dispatchEvent(new CustomEvent('mhubx_extension_pong'));
    }
  });
  window.addEventListener('mhubx_open_extensions', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_EXTENSIONS' }).catch(() => {});
  });
  connect();
  const observer = new MutationObserver(connect);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-logged-in'] });
  window.addEventListener('pagehide', event => { if (!event.persisted) observer.disconnect(); });
  window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
})();
