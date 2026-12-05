# Pakflow User & Session Management Server

Standalone Node.js server (zero external `npm` dependencies, built-in `node:sqlite`) tailored for the **Pakflow** Chrome extension.

## Quick Start

Requires **Node.js 22.5+** (verified on Node.js 24).

```powershell
cd D:\FlowByMk\server
npm start
```

Or double-click `start-server.bat`.

- **Production Domain:** `https://flowbyrizi.site`
- **Admin Control Panel:** `https://flowbyrizi.site/admin/` *(Local: `http://localhost:4000/admin/`)*
- **Member Web Portal:** `https://flowbyrizi.site/portal/dashboard.php` *(Local: `http://localhost:4000/portal/dashboard.php`)*
- **Default Bootstrap Admin:**
  - Email: `pakflow@gmail.com`
  - Password: `admin@123`
  > You can change the admin password anytime in **Settings → Admin Security**, or override via `config.json` / `ADMIN_EMAIL` & `ADMIN_PASSWORD` env vars.

To reset an admin password from the terminal:

```powershell
node src/reset-admin.js pakflow@gmail.com NewStrongPass123!
```

## Connecting the Pakflow Extension

1. Load `D:\FlowByMk` in `chrome://extensions` (Developer mode → Load unpacked).
2. Extension defaults to `https://flowbyrizi.site`. For local testing before deploying, expand **⚙ Advanced Server Settings** in the popup, enter `http://localhost:4000`, and click **Save Server URL**.
3. Create a member user and upload a Google Flow cookie session in `/admin/`.
4. Sign in via the extension popup or via **Sign in via Web Portal**.

## Hosting on `flowbyrizi.site` (Hostinger / VPS)

### Hostinger Node.js Web App (hPanel)
- **Framework preset:** Other / Express (`node`)
- **Root directory:** `/` *(recommended so Admin "Download Extension ZIP" works)* or `server` *(server API, Admin Panel & Member Portal)*
- **Start command:** `npm start`
- **Node.js version:** `20.x` or `22.x` (automatically uses `node:sqlite` on Node 22.13+/24+ or built-in atomic JSON store on Node 18/20/22.x with zero native C++ dependencies)

### VPS Reverse Proxy
Point DNS (`flowbyrizi.site`) to your server running `node server.js` (port `4000` by default or `PORT` env), and forward HTTPS traffic (`443`) to `http://127.0.0.1:4000` with `X-Forwarded-Proto` and `X-Forwarded-Host` headers (Nginx / Caddy / Cloudflare Tunnel).

## Features Included

- **User Management (`/admin/`)**: Create, edit, search, filter, suspend/activate, delete, export CSV.
- **Plans & Atomic Credit Ledger**: `25K Plan` (`credits_25000`), `45K Plan` (`credits_45000`), and `Unlimited` (`unlimited`), manual +/- credit adjustments, plan resets, and atomic SHA-256 `chargeId` deduplication (`flow:...` and `download4k:...`).
- **Device Binding & Session Revocation**: Per-user `maxDevices` limit, bound device viewer, one-click device reset, and forced token revocation.
- **Google Flow Cookie Sessions**: Paste JSON exports from Cookie-Editor, validate domains/expiry before saving, auto-increment `version` on update so extensions hot-swap Zero-Store rules, plus expiry alert logs (`/api/extension/report.php`).
- **Configurable Tariffs, Single-IP Proxy & WhatsApp Modal**: All managed live in `/admin/` Settings.
- **Member Web Portal (`/portal/dashboard.php`)**: Supports `portal-bridge.js` (`#mhubx-auth-bridge`) and `PHPSESSID` auto-sync.

## Running Tests

```powershell
cd D:\FlowByMk\server
npm test
```
