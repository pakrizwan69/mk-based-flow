# Flow by MK — New Version of New Extension (v4.0.0)

This directory (`new version of new extesion`) is the unified, hardened next-generation release combining the clean modern features of the new extension with the battle-tested Zero-Store security, network quota protection, and credit ledger of FlowByMK.

---

## 🚀 Key Implementations & Features

### 1. Omni Features & Multi-Model Display with Lower-Priority Wire Routing
* **User-Facing Models:** Displays the premium custom dropdown offering 4 models:
  * **Omni 1.1 Flash** (Cost: 12 credits)
  * **Veo 3.1 - Lite** (Cost: 4 credits)
  * **Veo 3.1 - Fast** (Cost: 10 credits)
  * **Veo 3.1 - Quality** (Cost: 100 credits)
* **Under-the-Hood Low Priority Routing:**
  * In the DOM (`omni-lite.js`), clicking any display model automatically selects Google's native `Veo 3.1 Lite [Lower Priority]` model.
  * In the network layer (`video-routing.js`), injected into the `MAIN` world at `document_start`, every video generation request (batch RPCs `YhhmEf`, `eb1hJf`, `MZZa6b` and REST `batchAsyncGenerateVideo`) has its outgoing model payload forcibly rewritten to `veo_3_1_t2v_lite_low_priority`, `veo_3_1_i2v_lite_low_priority`, or `veo_3_1_r2v_lite_low_priority`.
  * **Zero Google Quota Bleed:** Google's servers only ever receive requests for the lower-priority Lite model.

---

### 2. Real-Time Credits Management System Always Active
* **Live In-Page HUD (`flow-credits.js`):** A sleek bottom-right floating badge displaying live MK Credits (`MK credits: 45,000` or `Unlimited`).
* **Animated Notifications:** Green pill toasts announce model selection tariffs (e.g. `Omni model selected · 12 credits per video`), video completion deductions (`-12 Credits`), and 4K video download deductions (`4K download starting · 50 credits`).
* **Generation Observer & Deduplication (`generation-observer.js`):** Tracks video lifecycle from submit to confirmed completion. Identifies outputs via stable SHA-256 operation hashes to guarantee no video is ever charged twice.
* **Insufficient Balance Guard:** Automatically blocks video generation or 4K downloads when balance is depleted.

---

### 3. FlowByMK Branding in Red Accent
* **Shadow DOM Isolation (`flow-brand.js`):** Injected via a closed shadow root attached to `<html>`, ensuring zero interference with Google's React tree.
* **Branded Header:** Google Flow's native header is replaced with the red-accented **Flow by MK** brand mark:
  * `Flow by <span style="color:#ff4d5e">MK</span>`
  * Red radial glow: `box-shadow: 0 0 0 2px rgba(225,29,52,.45)`.
  * Pill dot & crown badges in `#ff4d5e`.
* **Red-Ringed Avatar & Member Cockpit:** The native Google profile avatar is masked by our branded avatar. Clicking it reveals the member's account card (name, email, active plan, MK balance, and model tariffs). Google's shared account email is completely shielded.

---

### 4. Zero-Store Enterprise Security
* **Zero-Store declarativeNetRequest (`background.js`):**
  * Cookies are injected dynamically on the wire using `chrome.declarativeNetRequest.updateSessionRules`.
  * `chrome.cookies.set()` is bypassed in default mode: cookies are **never written to disk**.
  * Cookie-Editor extensions and DevTools Application storage see **0 cookies**—preventing session theft.
* **DevTools & Anti-Inspection Shield (`anti-inspect.js`):**
  * Injected at `document_start` in the `MAIN` world.
  * Neutralizes `F12`, `Ctrl+Shift+I`, `Ctrl+Shift+J`, `Ctrl+Shift+C`, `Ctrl+U`.
  * Disables right-click context menu across Google Flow (while preserving text editing inside prompts/inputs).
* **Profile Shield (`flow-controls.js`):** Shields the ULTRA badge and account menu.

---

### 5. URL & History Persistence on Page Refresh
* **No Forced Redirects:** Removed the flawed `flow-redirect.js` from the new extension that previously redirected every non-root path to `/`.
* **Session Navigation Memory (`rememberFlowUrl` in `background.js`):**
  * Tracks active project paths (`/project/<uuid>` and `/fx/.../tools/flow/...`) on `webNavigation.onBeforeNavigate` and `onHistoryStateUpdated`.
  * Upon page refresh (F5 or manual reload) or re-injection, the exact current project and history URL is preserved and restored.

---

### 6. Agent Blocker & Strict Generation Constraints (1x, max 8s)
* **Agent Blocker (`agent-blocker.js`):**
  * Detects Google's "Agent" or "Flow Agent" toggles.
  * Automatically switches Flow back to "Video" mode.
  * Completely hides Agent controls with `display: none !important` and neutralizes all click/pointer/keyboard events.
* **1x Video Output Enforcement (`omni-lite.js`):**
  * Flow's output count controls (`x2`, `x3`, `x4`) are completely hidden.
  * Automatically forces selection of `x1`.
  * Blocks any submission attempt with count > 1.
* **Maximum 8-Second Video Duration:**
  * Only `4s`, `6s`, and `8s` durations are selectable.
  * `video-routing.js` rejects any explicit duration outside `[4, 6, 8]`.
  * Generates a warning toast if unsupported video parameters are attempted.

### 7. Unified Database Connection to New Extension Site
* **Live Production Backend:** Connected directly to the new extension site's backend database at:
  `https://gray-goshawk-949590.hostingersite.com`
* **Direct Database Endpoints:**
  * `POST /api/user/login`: Validates member credentials and registers device ID against the site database.
  * `GET /api/user/me`: Retrieves member profile, active days left, and expiration date.
  * `GET /api/user/cookie-sessions`: Dynamically lists all active server sessions from the database.
  * `GET /api/cookies/:id`: Retrieves full session cookie payloads from the database.
  * `GET /api/channel`: Retrieves live WhatsApp announcement channel configuration.
* **Zero-Store Database Injection:** Cookie sessions fetched from the database are transformed into in-memory `declarativeNetRequest` rules without saving them to Chrome's local cookie jar on disk.
* **Configurable Advanced Server Settings:** Users can switch to a custom domain (e.g., once DNS propagates) via the Advanced Server Settings accordion in the popup.

---

## 📂 File Map in this Directory

| File | Role |
| :--- | :--- |
| `manifest.json` | MV3 configuration with declarativeNetRequest, host permissions, and MAIN world scripts. |
| `background.js` | Service worker managing Zero-Store session rules, URL memory, proxy sync, and billing queue. |
| `video-routing.js` | MAIN-world interceptor: rewrites video RPCs to Lite Lower Priority, locks duration <= 8s. |
| `omni-lite.js` | 4-model UI dropdown, native Lite selection, 1x count enforcement, settings guard. |
| `generation-observer.js` | Observes video generation completions, deduplicates via SHA-256 hashes. |
| `flow-credits.js` | Floating bottom-right MK Credits HUD, animated deductions, 4K download billing. |
| `credits-core.js` | Model definitions (Omni Flash, Lite, Fast, Quality) and tariff constants. |
| `flow-brand.js` | Red Flow by MK branding, closed shadow root, custom avatar, member card. |
| `flow-controls.js` | Google account pill shield and homepage project card privacy filter. |
| `agent-blocker.js` | Disables Google Agent modes and enforces video mode. |
| `anti-inspect.js` | Blocks DevTools shortcuts and right-click inspection. |
| `portal-bridge.js` | Auto-detects signed-in member session on the portal. |
| `cookie-core.js` | Cookie validation, SameSite normalization, and scope preparation. |
| `popup.html` / `popup.js` / `popup.css` | Red Flow by MK popup with credit balance meter, plan status, and server controls. |
| `logo.png` / `icon*.png` | Brand assets and extension icons. |
