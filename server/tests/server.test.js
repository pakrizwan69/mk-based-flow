'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { createApp } = require('../src/app');
require(path.resolve(__dirname, '../../cookie-core.js'));
const CookieCore = globalThis.CookieCore;
const FlowCreditsCore = require(path.resolve(__dirname, '../../credits-core.js'));

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function makeSampleCookies(expOffsetSec = 86400 * 30) {
  const exp = Math.floor(Date.now() / 1000) + expOffsetSec;
  return [
    {
      name: 'SID',
      value: 'test_sid_value_123',
      domain: '.google.com',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'unspecified',
      expirationDate: exp
    },
    {
      name: '__Secure-1PSID',
      value: 'test_psid_value_456',
      domain: '.google.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      expirationDate: exp
    },
    {
      name: '__Host-next-auth.session-token',
      value: 'labs_token_789',
      domain: 'labs.google',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expirationDate: exp
    }
  ];
}

async function startTestServer(dbDriver = 'auto') {
  const { server, db, config } = createApp({
    dbPath: ':memory:',
    dbDriver,
    port: 0,
    host: '127.0.0.1',
    adminEmail: 'admin@test.local',
    adminPassword: 'AdminPassword123!'
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    db,
    config,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await db.close();
    }
  };
}

async function reqJson(baseUrl, pathStr, options = {}) {
  const headers = { Accept: 'application/json', ...options.headers };
  let body = options.body;
  if (body && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + pathStr, {
    method: options.method || 'GET',
    headers,
    body
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, headers: res.headers, text, json };
}

for (const dbDriver of ['sqlite', 'json']) {
test(`Full end-to-end admin + extension + portal integration (${dbDriver})`, async () => {
  const srv = await startTestServer(dbDriver);
  try {
    const { baseUrl } = srv;

    // 1. Health & Admin UI static assets
    const health = await reqJson(baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const adminHtml = await fetch(baseUrl + '/admin/');
    assert.equal(adminHtml.status, 200);
    assert.match(await adminHtml.text(), /Pakflow|Pak<span>flow<\/span>/);

    // 2. Unauthorized admin endpoint rejection
    const unauth = await reqJson(baseUrl, '/api/admin/users');
    assert.equal(unauth.status, 401);

    // 3. Admin login
    const adminLogin = await reqJson(baseUrl, '/api/admin/login', {
      method: 'POST',
      body: { email: 'admin@test.local', password: 'AdminPassword123!' }
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.success, true);
    const adminToken = adminLogin.json.token;
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    // 4. Reject invalid non-Google cookies, accept valid Google Flow cookies
    const badCookies = await reqJson(baseUrl, '/api/admin/cookies', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        name: 'Bad Slot',
        cookiesJson: JSON.stringify([{ name: 'foo', value: 'bar', domain: 'example.com' }])
      }
    });
    assert.equal(badCookies.status, 400);

    // Reject weak password on user creation with 400
    const weakUser = await reqJson(baseUrl, '/api/admin/users', {
      method: 'POST',
      headers: adminHeaders,
      body: { email: 'weak@example.com', password: '123' }
    });
    assert.equal(weakUser.status, 400);

    const validCookies = makeSampleCookies();
    const slotRes = await reqJson(baseUrl, '/api/admin/cookies', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        name: 'Primary Flow Slot',
        status: 'active',
        cookiesJson: JSON.stringify(validCookies),
        notes: 'Main Pro Ultra account'
      }
    });
    assert.equal(slotRes.status, 201);
    const slotId = slotRes.json.session.id;
    assert.equal(slotRes.json.session.cookie_count, 3);
    assert.equal(slotRes.json.session.version, 1);

    // 5. Create member user (45K plan, max 1 device) & Unlimited user
    const memberCreate = await reqJson(baseUrl, '/api/admin/users', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        name: 'Sara Khan',
        email: 'sara@example.com',
        password: 'MemberPass99!',
        creditPlan: 'credits_45000',
        daysValid: 30,
        maxDevices: 1,
        notes: 'WhatsApp paid'
      }
    });
    assert.equal(memberCreate.status, 201);
    const saraId = memberCreate.json.user.id;
    assert.equal(memberCreate.json.user.balance, 45000);

    const unlCreate = await reqJson(baseUrl, '/api/admin/users', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        name: 'Vip User',
        email: 'vip@example.com',
        password: 'VipPass99!',
        creditPlan: 'unlimited',
        daysValid: 0
      }
    });
    assert.equal(unlCreate.status, 201);
    assert.equal(unlCreate.json.user.unlimited, true);

    // 6. Extension login + device limit enforcement
    const extLogin1 = await reqJson(baseUrl, '/api/user/login', {
      method: 'POST',
      body: { email: 'sara@example.com', password: 'MemberPass99!', deviceId: 'dev_laptop_1' }
    });
    assert.equal(extLogin1.status, 200);
    assert.equal(extLogin1.json.user.creditBalance, 45000);
    const saraToken = extLogin1.json.token;

    // Second device should be blocked when maxDevices=1
    const extLogin2 = await reqJson(baseUrl, '/api/user/login', {
      method: 'POST',
      body: { email: 'sara@example.com', password: 'MemberPass99!', deviceId: 'dev_phone_2' }
    });
    assert.equal(extLogin2.status, 403);

    // Same device can sign in again
    const extLoginRepeat = await reqJson(baseUrl, '/api/user/login', {
      method: 'POST',
      body: { email: 'sara@example.com', password: 'MemberPass99!', deviceId: 'dev_laptop_1' }
    });
    assert.equal(extLoginRepeat.status, 200);

    // Reset devices as admin -> now dev_phone_2 works
    const devReset = await reqJson(baseUrl, `/api/admin/users/${saraId}/reset-devices`, {
      method: 'POST',
      headers: adminHeaders,
      body: {}
    });
    assert.equal(devReset.status, 200);
    const extLoginAfterReset = await reqJson(baseUrl, '/api/user/login', {
      method: 'POST',
      body: { email: 'sara@example.com', password: 'MemberPass99!', deviceId: 'dev_phone_2' }
    });
    assert.equal(extLoginAfterReset.status, 200);

    const saraHeaders = { Authorization: `Bearer ${saraToken}`, 'X-Session-ID': saraToken };

    // 7. Extension session.php + fallback /api/user/me + /api/user/cookie-sessions
    const sess = await reqJson(baseUrl, '/api/extension/session.php', { headers: saraHeaders });
    assert.equal(sess.status, 200);
    assert.equal(sess.json.slots.length, 1);
    assert.equal(sess.json.activeSlot, String(slotId));

    const me = await reqJson(baseUrl, '/api/user/me', { headers: saraHeaders });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'sara@example.com');

    const cs = await reqJson(baseUrl, '/api/user/cookie-sessions', { headers: saraHeaders });
    assert.equal(cs.status, 200);
    assert.equal(cs.json.sessions.length, 1);

    // 8. Fetch cookies & verify exact compatibility with extension CookieCore
    const cookiesResp = await reqJson(baseUrl, `/api/cookies/${slotId}`, { headers: saraHeaders });
    assert.equal(cookiesResp.status, 200);
    const parsedByExt = CookieCore.parseCookieInput(JSON.stringify(cookiesResp.json.cookies));
    const preparedByExt = CookieCore.prepareImport(parsedByExt);
    assert.equal(preparedByExt.prepared.length, 3);

    const cookiesPhpResp = await reqJson(baseUrl, `/api/extension/cookies.php?slot=${slotId}`, { headers: saraHeaders });
    assert.equal(cookiesPhpResp.status, 200);
    assert.equal(cookiesPhpResp.json.cookies.length, 3);

    // 9. Credits & atomic charge deduplication (including concurrent calls!)
    const credResp = await reqJson(baseUrl, '/api/extension/credits.php', { headers: saraHeaders });
    assert.equal(credResp.status, 200);
    assert.equal(credResp.json.balance, 45000);
    const normalizedCfg = FlowCreditsCore.normalizeConfig(credResp.json);
    assert.equal(normalizedCfg.modelCosts.omni_flash, 12);
    assert.equal(normalizedCfg.modelCosts.veo_lite, 12);
    assert.equal(normalizedCfg.modelCosts.veo_fast, 12);
    assert.equal(normalizedCfg.modelCosts.veo_quality, 12);

    // Every model deducts 12 credits per video
    const liteCharge = await reqJson(baseUrl, '/api/extension/charge.php', {
      method: 'POST',
      headers: saraHeaders,
      body: { chargeId: `flow:${sha256('op-lite-check')}`, model: 'veo_lite', outcome: 'completed' }
    });
    assert.equal(liteCharge.status, 200);
    assert.equal(liteCharge.json.deducted, 12);
    assert.equal(liteCharge.json.balance, 44988);

    const chargeId1 = `flow:${sha256('op-video-1')}`;
    const [c1a, c1b] = await Promise.all([
      reqJson(baseUrl, '/api/extension/charge.php', {
        method: 'POST',
        headers: saraHeaders,
        body: { chargeId: chargeId1, model: 'omni_flash', outcome: 'completed' }
      }),
      reqJson(baseUrl, '/api/extension/charge.php', {
        method: 'POST',
        headers: saraHeaders,
        body: { chargeId: chargeId1, model: 'omni_flash', outcome: 'completed' }
      })
    ]);
    assert.equal(c1a.status, 200);
    assert.equal(c1b.status, 200);
    // Deducted only ONCE (12 credits -> 44976)
    assert.equal(c1a.json.balance, 44976);
    assert.equal(c1b.json.balance, 44976);

    // 4K download charge (50 credits -> 44926)
    const dlChargeId = `download4k:${sha256('dl-1')}`;
    const dlResp = await reqJson(baseUrl, '/api/extension/charge.php', {
      method: 'POST',
      headers: saraHeaders,
      body: { chargeId: dlChargeId, kind: 'download_4k', outcome: 'starting' }
    });
    assert.equal(dlResp.status, 200);
    assert.equal(dlResp.json.deducted, 50);
    assert.equal(dlResp.json.balance, 44926);

    // Legacy non-SHA256 charge IDs are rejected
    const badCharge = await reqJson(baseUrl, '/api/extension/charge.php', {
      method: 'POST',
      headers: saraHeaders,
      body: { chargeId: 'legacy-click-123', model: 'omni_flash' }
    });
    assert.equal(badCharge.status, 400);

    // Insufficient balance check (set balance to 5, try 12-credit model)
    await reqJson(baseUrl, `/api/admin/users/${saraId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { creditBalance: 5 }
    });
    const lowResp = await reqJson(baseUrl, '/api/extension/charge.php', {
      method: 'POST',
      headers: saraHeaders,
      body: { chargeId: `flow:${sha256('op-video-2')}`, model: 'omni_flash', outcome: 'completed' }
    });
    assert.equal(lowResp.status, 402);

    // Unlimited user charge does not deduct numerically
    const vipLogin = await reqJson(baseUrl, '/api/user/login', {
      method: 'POST',
      body: { email: 'vip@example.com', password: 'VipPass99!', deviceId: 'vip_dev' }
    });
    const vipCharge = await reqJson(baseUrl, '/api/extension/charge.php', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vipLogin.json.token}` },
      body: { chargeId: `flow:${sha256('vip-op-1')}`, model: 'veo_quality', outcome: 'completed' }
    });
    assert.equal(vipCharge.status, 200);
    assert.equal(vipCharge.json.unlimited, true);
    assert.equal(vipCharge.json.deducted, 0);

    // 10. Proxy, Settings, Channel, Report
    const settingsPut = await reqJson(baseUrl, '/api/admin/settings', {
      method: 'PUT',
      headers: adminHeaders,
      body: {
        proxy: { enabled: true, scheme: 'PROXY', host: '10.20.30.40', port: 3128, username: 'u1', password: 'p1' },
        channel: { enabled: true, title: 'Join MK Channel', link: 'https://whatsapp.com/channel/test' }
      }
    });
    assert.equal(settingsPut.status, 200);

    const proxyExt = await reqJson(baseUrl, '/api/extension/proxy.php', { headers: saraHeaders });
    assert.equal(proxyExt.status, 200);
    assert.equal(proxyExt.json.enabled, true);
    assert.equal(proxyExt.json.host, '10.20.30.40');

    const channelExt = await reqJson(baseUrl, '/api/channel');
    assert.equal(channelExt.status, 200);
    assert.equal(channelExt.json.channel.enabled, true);
    assert.equal(channelExt.json.channel.title, 'Join MK Channel');

    const reportExt = await reqJson(baseUrl, '/api/extension/report.php', {
      method: 'POST',
      headers: saraHeaders,
      body: { slot: String(slotId), version: 1, reason: 'Flow redirected to Google sign-in' }
    });
    assert.equal(reportExt.status, 200);

    // 11. Member Web Portal login + PHPSESSID auth bridge
    const portalLogin = await reqJson(baseUrl, '/portal/api/login', {
      method: 'POST',
      body: { email: 'sara@example.com', password: 'MemberPass99!' }
    });
    assert.equal(portalLogin.status, 200);
    const setCookie = portalLogin.headers.get('set-cookie') || '';
    const phpSessMatch = setCookie.match(/PHPSESSID=([^;]+)/);
    assert.ok(phpSessMatch, 'Portal login sets PHPSESSID cookie');
    const phpSid = decodeURIComponent(phpSessMatch[1]);

    const portalPage = await fetch(baseUrl + '/portal/dashboard.php', {
      headers: { Cookie: `PHPSESSID=${encodeURIComponent(phpSid)}` }
    });
    const portalHtml = await portalPage.text();
    assert.match(portalHtml, /id="mhubx-auth-bridge"\s+data-logged-in="1"/);

    // Extension can authenticate using PHPSESSID from portal
    const extViaPhp = await reqJson(baseUrl, '/api/extension/session.php', {
      headers: { 'X-Session-ID': phpSid, Authorization: `Bearer ${phpSid}` }
    });
    assert.equal(extViaPhp.status, 200);
    assert.equal(extViaPhp.json.user.email, 'sara@example.com');

    // 13. Pre-configured Extension ZIP download (both default/publicUrl and custom ?server=)
    const zipResp = await fetch(baseUrl + '/api/admin/extension-zip?server=https://flowbyrizi.site', { headers: adminHeaders });
    assert.equal(zipResp.status, 200);
    const zipBuf = Buffer.from(await zipResp.arrayBuffer());
    assert.equal(zipBuf.subarray(0, 4).toString('hex'), '504b0304');
    assert.ok(zipBuf.includes(Buffer.from('manifest.json')));
    assert.ok(zipBuf.includes(Buffer.from('background.js')));

    // 12. Suspending a user immediately disconnects extension on next check (403)
    await reqJson(baseUrl, `/api/admin/users/${saraId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { status: 'suspended' }
    });
    const suspendedSync = await reqJson(baseUrl, '/api/extension/session.php', { headers: saraHeaders });
    assert.equal(suspendedSync.status, 403);
  } finally {
    await srv.close();
  }
});
}
