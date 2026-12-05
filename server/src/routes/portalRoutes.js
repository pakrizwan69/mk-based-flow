'use strict';

const { HttpError, sendJson, sendHtml, readJson, getClientIp } = require('../http');
const { getSetting } = require('../db');
const {
  verifyPassword,
  parseCookiesHeader,
  escapeHtml,
  normalizeTariffs,
  DEFAULT_TARIFFS
} = require('../security');
const {
  assertUserEligible,
  buildUserDto,
  createSession,
  getSessionUser
} = require('../auth');

function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:4000';
  return `${proto}://${host}`;
}

function renderPortalPage({ req, user, tariffs, channel, ledger }) {
  const origin = requestOrigin(req);
  const signedIn = Boolean(user);
  const dto = user ? buildUserDto(user) : null;
  const planNames = { credits_25000: '25K Plan', credits_45000: '45K Plan', unlimited: 'Unlimited' };

  const bridgeAttr = signedIn
    ? `data-logged-in="1" data-base-url="${escapeHtml(origin)}"`
    : `data-logged-in="0" data-base-url="${escapeHtml(origin)}"`;

  const pct = dto && !dto.unlimited && dto.planCredits
    ? Math.max(0, Math.min(100, Math.round((dto.balance / dto.planCredits) * 100)))
    : 100;

  const ledgerRowsHtml = (ledger || []).map(item => {
    const sign = item.amount > 0 ? `+${item.amount.toLocaleString('en-US')}` : item.amount < 0 ? item.amount.toLocaleString('en-US') : '0';
    const cls = item.amount > 0 ? 'pos' : item.amount < 0 ? 'neg' : 'neu';
    return `<tr>
      <td>${escapeHtml(item.note || item.kind)}</td>
      <td class="${cls}">${escapeHtml(sign)}</td>
      <td>${item.balance_after === null ? 'Unlimited' : escapeHtml(Number(item.balance_after).toLocaleString('en-US'))}</td>
      <td>${escapeHtml(String(item.created_at || '').replace('T', ' ').slice(0, 16))}</td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Pakflow Member Portal</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #08080c;
      --card: rgba(255,255,255,.04);
      --line: rgba(255,255,255,.09);
      --text: #f5f5f7;
      --muted: #a1a1aa;
      --accent: #ff4d5e;
      --grad: linear-gradient(135deg, #e11d34, #ff5a4f 60%, #ff8a5c);
    }
    * { box-sizing: border-box; margin: 0; }
    body {
      min-height: 100vh; background: radial-gradient(circle at top right, rgba(225,29,52,.18), transparent 45%), var(--bg);
      color: var(--text); font-family: 'Segoe UI', Inter, system-ui, sans-serif; padding: 28px 16px;
    }
    .wrap { max-width: 880px; margin: 0 auto; }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 24px; flex-wrap: wrap; }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-dot { width: 40px; height: 40px; border-radius: 50%; background: #060609; display: grid; place-items: center; overflow: hidden; box-shadow: 0 6px 20px rgba(34,197,94,.22); border: 1.5px solid rgba(255,255,255,.16); flex: none; }
    .brand-dot img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .brand h1 { font-size: 20px; font-weight: 700; }
    .brand h1 span { color: var(--accent); }
    .nav { display: flex; gap: 10px; align-items: center; }
    .btn {
      height: 38px; padding: 0 16px; border-radius: 999px; border: 1px solid var(--line);
      background: rgba(255,255,255,.06); color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none;
      display: inline-flex; align-items: center; gap: 8px;
    }
    .btn.primary { background: var(--grad); border-color: transparent; box-shadow: 0 8px 20px rgba(225,29,52,.32); }
    .btn:hover { filter: brightness(1.08); }
    .card {
      background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 22px; margin-bottom: 18px;
      backdrop-filter: blur(12px);
    }
    .login-box { max-width: 420px; margin: 40px auto; }
    .field { margin-bottom: 14px; }
    .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .field input {
      width: 100%; height: 42px; padding: 0 13px; border-radius: 12px; border: 1px solid var(--line);
      background: rgba(0,0,0,.35); color: #fff; font-size: 14px; outline: none;
    }
    .field input:focus { border-color: var(--accent); }
    .msg { font-size: 13px; margin-top: 10px; min-height: 18px; color: #fecdd3; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .kpi h3 { font-size: 11px; text-transform: uppercase; letter-spacing: .7px; color: var(--muted); margin-bottom: 8px; }
    .kpi .val { font-size: 28px; font-weight: 700; }
    .meter { height: 8px; border-radius: 99px; background: rgba(255,255,255,.1); margin-top: 12px; overflow: hidden; }
    .meter i { display: block; height: 100%; background: var(--grad); border-radius: 99px; }
    .plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-top: 12px; }
    .plan { border: 1px solid var(--line); border-radius: 16px; padding: 16px; background: rgba(255,255,255,.02); }
    .plan.active { border-color: var(--accent); background: rgba(225,29,52,.12); }
    .plan h4 { font-size: 16px; margin-bottom: 4px; }
    .plan p { font-size: 13px; color: var(--muted); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 10px; }
    th, td { padding: 10px 8px; border-bottom: 1px solid var(--line); text-align: left; }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .5px; }
    .pos { color: #4ade80; font-weight: 600; }
    .neg { color: #fb7185; font-weight: 600; }
    .neu { color: #fbbf24; font-weight: 600; }
    .ext-pill { font-size: 12px; padding: 5px 11px; border-radius: 999px; border: 1px solid rgba(34,197,94,.35); background: rgba(34,197,94,.1); color: #bbf7d0; }
  </style>
</head>
<body>
  <div id="mhubx-auth-bridge" ${bridgeAttr} hidden></div>
  <div class="wrap">
    <div class="top">
      <div class="brand">
        <div class="brand-dot"><img src="/admin/logo-emblem.png" alt="Pakflow"></div>
        <div>
          <h1>Pak<span>flow</span> Portal</h1>
          <div style="font-size:12px;color:var(--muted)">Member Account &amp; Credit Ledger</div>
        </div>
      </div>
      <div class="nav">
        <span id="extBadge" class="ext-pill" style="display:none">Extension Connected</span>
        ${signedIn ? `<a class="btn primary" href="https://flow.google.com/" target="_blank" rel="noopener">Open Google Flow</a>
          <button id="portalLogoutBtn" class="btn" type="button">Sign Out</button>` : `<a class="btn" href="/admin/">Admin Panel</a>`}
      </div>
    </div>

    ${!signedIn ? `
      <div class="card login-box">
        <h2 style="font-size:20px;margin-bottom:6px">Member Sign In</h2>
        <p style="font-size:13px;color:var(--muted);margin-bottom:18px">Sign in with your Pakflow credentials to sync your extension automatically.</p>
        <form id="portalLoginForm">
          <div class="field">
            <label for="email">Email Address</label>
            <input id="email" type="email" required placeholder="member@example.com" autocomplete="username">
          </div>
          <div class="field">
            <label for="password">Password</label>
            <input id="password" type="password" required placeholder="••••••••" autocomplete="current-password">
          </div>
          <button class="btn primary" type="submit" style="width:100%;justify-content:center;height:42px">Sign In to Portal</button>
          <div id="loginMsg" class="msg"></div>
        </form>
      </div>
    ` : `
      <div class="grid">
        <div class="card kpi">
          <h3>Member</h3>
          <div class="val" style="font-size:20px">${escapeHtml(dto.name)}</div>
          <div style="font-size:13px;color:var(--muted);margin-top:4px">${escapeHtml(dto.email)}</div>
        </div>
        <div class="card kpi">
          <h3>Pakflow Credits</h3>
          <div class="val">${dto.unlimited ? '∞ Unlimited' : escapeHtml(Number(dto.balance).toLocaleString('en-US'))}</div>
          <div style="font-size:12px;color:var(--muted);margin-top:2px">${dto.unlimited ? 'No deduction limit' : `of ${escapeHtml(Number(dto.planCredits).toLocaleString('en-US'))} plan allowance`}</div>
          <div class="meter"><i style="width:${pct}%"></i></div>
        </div>
        <div class="card kpi">
          <h3>Membership</h3>
          <div class="val" style="font-size:22px">${escapeHtml(planNames[dto.plan] || dto.plan)}</div>
          <div style="font-size:13px;color:var(--muted);margin-top:6px">${dto.expiresAt ? `${escapeHtml(dto.daysLeft)} day(s) remaining` : 'Lifetime access'}</div>
        </div>
      </div>

      <div id="plans" class="card">
        <h2 style="font-size:16px;margin-bottom:4px">Available Plans</h2>
        <p style="font-size:12.5px;color:var(--muted)">Contact your administrator to upgrade or top up your Pakflow credit allowance.</p>
        <div class="plans">
          <div class="plan ${dto.plan === 'credits_25000' ? 'active' : ''}">
            <h4>25K Plan</h4>
            <p>25,000 Pakflow credits per cycle</p>
          </div>
          <div class="plan ${dto.plan === 'credits_45000' ? 'active' : ''}">
            <h4>45K Plan</h4>
            <p>45,000 Pakflow credits per cycle</p>
          </div>
          <div class="plan ${dto.plan === 'unlimited' ? 'active' : ''}">
            <h4>Unlimited Plan</h4>
            <p>Unlimited Pakflow video creations</p>
          </div>
        </div>
        ${channel?.enabled && channel?.link ? `<div style="margin-top:14px"><a class="btn" href="${escapeHtml(channel.link)}" target="_blank" rel="noopener">${escapeHtml(channel.title || 'WhatsApp Support Channel')}</a></div>` : ''}
      </div>

      <div class="card">
        <h2 style="font-size:16px;margin-bottom:8px">Credit Tariffs</h2>
        <div style="display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--muted)">
          <span>Omni 1.1 Flash: <b style="color:#fff">${tariffs.modelCosts.omni_flash}</b></span>
          <span>Veo 3.1 Lite: <b style="color:#fff">${tariffs.modelCosts.veo_lite}</b></span>
          <span>Veo 3.1 Fast: <b style="color:#fff">${tariffs.modelCosts.veo_fast}</b></span>
          <span>Veo 3.1 Quality: <b style="color:#fff">${tariffs.modelCosts.veo_quality}</b></span>
          <span>4K Download: <b style="color:#fff">${tariffs.downloadCosts.video4k}</b></span>
        </div>
      </div>

      <div class="card">
        <h2 style="font-size:16px;margin-bottom:6px">Recent Credit History</h2>
        ${ledgerRowsHtml ? `<table>
          <thead><tr><th>Activity</th><th>Change</th><th>Balance</th><th>Time (UTC)</th></tr></thead>
          <tbody>${ledgerRowsHtml}</tbody>
        </table>` : `<p style="font-size:13px;color:var(--muted);margin-top:8px">No credit transactions recorded yet.</p>`}
      </div>
    `}
  </div>

  <script>
    window.addEventListener('mhubx_extension_pong', () => {
      const b = document.getElementById('extBadge');
      if (b) b.style.display = 'inline-flex';
    });
    window.dispatchEvent(new CustomEvent('mhubx_portal_ping'));

    document.getElementById('portalLoginForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const msg = document.getElementById('loginMsg');
      msg.textContent = 'Signing in...';
      try {
        const res = await fetch('/portal/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: document.getElementById('email').value,
            password: document.getElementById('password').value
          })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          msg.textContent = data.error || 'Sign in failed.';
          return;
        }
        location.reload();
      } catch (err) {
        msg.textContent = err.message || 'Network error.';
      }
    });

    document.getElementById('portalLogoutBtn')?.addEventListener('click', async () => {
      await fetch('/portal/api/logout', { method: 'POST' });
      location.reload();
    });
  </script>
</body>
</html>`;
}

async function handlePortalRoutes({ req, res, pathname, db, config }) {
  if (req.method === 'POST' && pathname === '/portal/api/login') {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) throw new HttpError(400, 'Email and password are required.');

    const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw new HttpError(401, 'Invalid email or password.');
    }
    assertUserEligible(user);

    const { token } = createSession(db, {
      userId: user.id,
      kind: 'web',
      userAgent: req.headers['user-agent'] || '',
      ip: getClientIp(req),
      ttlDays: config.tokenTtlDays
    });

    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const secureFlag = (proto === 'https' || Boolean(req.socket?.encrypted)) ? '; Secure' : '';
    const cookieFlags = `PHPSESSID=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureFlag}; Max-Age=${config.tokenTtlDays * 86400}`;
    sendJson(res, 200, { success: true, user: buildUserDto(user) }, { 'Set-Cookie': cookieFlags });
    return true;
  }

  if (req.method === 'POST' && pathname === '/portal/api/logout') {
    const cookies = parseCookiesHeader(req.headers.cookie);
    if (cookies.PHPSESSID) {
      db.prepare(`DELETE FROM sessions WHERE token = ?`).run(cookies.PHPSESSID);
    }
    sendJson(res, 200, { success: true }, { 'Set-Cookie': 'PHPSESSID=; Path=/; HttpOnly; Max-Age=0' });
    return true;
  }

  if (req.method === 'GET' && (pathname === '/portal' || pathname === '/portal/' || pathname === '/portal/login' || pathname === '/portal/dashboard.php')) {
    const cookies = parseCookiesHeader(req.headers.cookie);
    let user = null;
    if (cookies.PHPSESSID) {
      const candidate = getSessionUser(db, cookies.PHPSESSID);
      if (candidate) {
        try {
          assertUserEligible(candidate);
          user = candidate;
        } catch {
          user = null;
        }
      }
    }

    const tariffs = normalizeTariffs(getSetting(db, 'tariffs', DEFAULT_TARIFFS));
    const channel = getSetting(db, 'channel', { enabled: false });
    const ledger = user
      ? db.prepare(`SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 20`).all(user.id)
      : [];

    sendHtml(res, 200, renderPortalPage({ req, user, tariffs, channel, ledger }));
    return true;
  }

  return false;
}

module.exports = { handlePortalRoutes };
