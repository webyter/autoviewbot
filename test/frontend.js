'use strict';

// npm run test:frontend uses installed Google Chrome, or CHROME_PATH.
// Serve the real frontend with local fixtures. Never start a WhatsApp worker.
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { chromium, firefox, webkit } = require('playwright-core');
const checkServer = require('./frontend-server');
const express = require('express');
const QRCode = require('qrcode');

async function run() {
  const app = express();
  let authenticated = false;
  let session = { status: 'disconnected' };
  let settings = { autoStatusView: true, statusReaction: ['💚'], voiceNotes: true };
  const qr = await QRCode.toDataURL('offline fixture');
  app.use(express.json());
  app.use(express.static(path.resolve(__dirname, '../public'), { extensions: ['html'] }));
  app.get('/api/csrf', (_, res) => res.json({ token: 'test', context: 'test', authenticated }));
  app.post('/api/login', (_, res) => { authenticated = true; res.json({ ok: true }); });
  app.get('/api/session', (_, res) => res.json({ settings, ...session }));
  app.post('/api/session/connect', (req, res) => {
    session = req.body.phoneNumber
      ? { status: 'pairing', connectionMethod: 'pairing', pairingCode: 'ABCD1234', pairingExpiresAt: Date.now() + 60000 }
      : { status: 'qr', connectionMethod: 'qr', qr: '/api/session/qr', qrRevision: 1 };
    res.json({ ok: true });
  });
  app.get('/api/session/qr', (_, res) => res.json({ dataUrl: qr, revision: 1 }));
  app.post('/api/session/disconnect', (_, res) => { session = { status: 'disconnected' }; res.json({ ok: true }); });
  app.patch('/api/settings', (req, res) => { Object.assign(settings, req.body); res.json({ settings }); });
  app.get('/api/admin/groq-test', (_, res) => res.json({ ok: true, model: 'offline-model' }));
  app.get('/api/admin/users', (_, res) => res.json({ users: [{ user_id: 1, username: 'testmember', rental_expires_at: '2020-01-01' }] }));
  app.get('/api/admin/notifications', (_, res) => res.json({ notifications: [{
    id: 'notice', title: 'T'.repeat(120), message: 'A'.repeat(300), type: 'announcement'
  }] }));
  app.get('/api/public-settings', (_, res) => res.json({ adminWhatsApp: '12025550123' }));
  app.get(['/api/notifications', '/api/admin/:resource'], (_, res) => res.json({}));

  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const engine = process.env.FRONTEND_BROWSER || 'chrome';
    const browserType = { chrome: chromium, firefox, webkit }[engine];
    assert.ok(browserType, 'Choose chrome, firefox or webkit for FRONTEND_BROWSER');
    const executablePath = process.env.FRONTEND_BROWSER_PATH || (engine === 'chrome' && process.env.CHROME_PATH);
    browser = await browserType.launch(executablePath ? { executablePath } : engine === 'chrome' ? { channel: 'chrome' } : {});
    const page = await browser.newPage();
    const errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== base) errors.push(request.url());
    });
    async function checkLayout() {
      for (const width of [320, 375, 420, 680, 681, 768, 860, 861, 1024, 1366]) {
        await page.setViewportSize({ width, height: 800 });
        const overflow = await page.evaluate(async () => {
          await document.fonts.ready;
          return [...document.querySelectorAll('body, .row-text, .admin-user-card, .link-actions, .auth-card')]
            .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
            .map(el => el.className || el.tagName);
        });
        assert.deepEqual(overflow, [], page.url() + ' overflow at ' + width + 'px: ' + overflow.join(', '));
      }
    }

    await page.addInitScript(() => {
      localStorage.setItem('wa_auth', '1');
      localStorage.setItem('wa_status', 'connected');
    });
    await page.goto(base + '/register?invite=example');
    assert.equal(await page.inputValue('#register-invite'), 'example');
    await page.waitForSelector('#register-contact-admin');
    await page.fill('#register-username', 'testuser');
    await page.fill('#register-password', '😀'.repeat(19));
    await page.fill('#confirm-password', '😀'.repeat(19));
    await page.click('#register-submit');
    assert.match(await page.innerText('#register-error'), /72 UTF-8 bytes/);
    await page.fill('#register-password', 'example1');
    await page.fill('#confirm-password', 'example2');
    await page.click('#register-submit');
    assert.match(await page.innerText('#register-error'), /do not match/);
    await checkLayout();
    await page.route('**/api/csrf', route => route.abort(), {times:1});
    await page.goto(base);
    await page.waitForSelector('#retry-auth');
    assert.equal(await page.isVisible('#login'), false);
    await page.click('#retry-auth');
    await page.waitForSelector('#login');
    assert.equal(await page.isVisible('#dashboard'), false);
    await checkLayout();
    await page.fill('#username', 'demo');
    await page.fill('#password', 'example');
    await page.press('#password', 'Enter');
    await page.waitForSelector('#generate-qr');
    await checkLayout();
    await page.setViewportSize({width:375,height:720});
    await page.evaluate(() => show('Settings saved.'));
    await page.waitForTimeout(300);
    const toast = await page.locator('#message').boundingBox();
    const nav = await page.locator('.workspace-nav').boundingBox();
    assert.ok(toast.y + toast.height <= nav.y, 'message must clear mobile navigation');
    await page.setViewportSize({width:1280,height:800});
    const groups = await page.locator('#groups-section').boundingBox();
    const automation = await page.locator('#automation-section').boundingBox();
    assert.ok(groups.y < automation.y + automation.height && groups.x < automation.x);
    await page.click('#generate-qr');
    await page.waitForFunction(() => document.getElementById('qr').naturalWidth > 0);
    await page.route('**/api/session', route => route.abort(), {times:1});
    await page.evaluate(() => refresh());
    await page.waitForSelector('#sync-warning');
    assert.equal(await page.getAttribute('#qr', 'src'), null);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => document.getElementById('qr').naturalWidth > 0);
    assert.equal(await page.isVisible('#sync-warning'), false);
    await page.press('#switch-method-qr', 'ArrowRight');
    await page.evaluate(() => refresh());
    assert.equal(await page.isVisible('#phone'), true, 'poll must preserve selected tab');
    await page.click('#cancel-qr');
    await page.waitForSelector('#status[data-state=disconnected]');
    await page.fill('#phone', '+1 202 555 0123');
    await page.press('#phone', 'Enter');
    await page.waitForSelector('#pairing-code');
    assert.equal(await page.textContent('#pairing-code'), 'ABCD-1234');
    assert.match(await page.innerText('#pairing-countdown'), /Expires in/);
    await checkLayout();
    session.pairingExpiresAt = Date.now() - 1;
    await page.evaluate(() => refresh());
    assert.equal(await page.isVisible('#pairing-code'), false);
    assert.equal(await page.getAttribute('#status', 'data-state'), 'pairing-expired');
    assert.equal(await page.getAttribute('#copy-pairing', 'data-code'), '');
    assert.equal(await page.isEnabled('#connect'), true);
    await page.click('#switch-method-qr');
    session = { status: 'disconnected', rentalExpired: true };
    await page.evaluate(() => refresh());
    assert.equal(await page.isVisible('#rental-banner'), true);
    assert.equal(await page.isVisible('#generate-qr'), false);
    session = {status:'disconnected', rentalDaysLeft:1, rentalExpiresAt:new Date(Date.now()+3600000).toISOString()};
    await page.route('**/api/notifications', route => route.fulfill({ json:{ notifications:[
      {id:'renew-example',title:'Access ends within 24 hours',message:'Renew access',type:'warning'}
    ] }}), {times:1});
    await page.evaluate(() => refresh());
    await page.waitForSelector('[data-renewal]');
    assert.match(await page.innerText('#rental-message'), /Access ends/);
    session = {status:'disconnected', rentalDaysLeft:31, rentalExpiresAt:new Date(Date.now()+31*86400000).toISOString()};
    await page.evaluate(() => refresh());
    assert.equal(await page.locator('[data-renewal]').count(),0);
    assert.match(await page.innerText('#rental-message'), /31 days remaining/);
    for (const status of ['reconnecting','disconnecting','connecting']) {
      session = {status, enabled:true, connectionMethod:null};
      await page.evaluate(() => refresh());
      assert.equal(await page.isVisible('#connection-method-switcher'), false);
      assert.equal(await page.isVisible('#connect-steps'), false);
      assert.equal(await page.isVisible('#generate-qr'), false);
      assert.equal(await page.isVisible('#cancel-qr'), true);
      assert.equal(await page.isDisabled('#cancel-qr'), status === 'disconnecting');
    }
    session = { status: 'connected', linkedAccount: { name: 'Test account' },
      activity: { received: 10, processed: 8, ignored: 1, failed: 1, acknowledged: 7, submitted: 8,
        memoryMb: 105, reportedAt: Date.now(), reconnects: 2, lastDisconnectAt: Date.now(), disconnectCode: 428 } };
    await page.evaluate(() => refresh());
    assert.equal(await page.isVisible('#linked-account'), true);
    assert.equal(await page.isVisible('#connection-method-switcher'), false);
    assert.equal(await page.textContent('#cmd-acks'), '7 / 8');
    assert.match(await page.textContent('#activity-detail'), /428/);
    await page.route('**/api/session', route => route.fulfill({ status:503, json:{error:'Unavailable'} }), { times:1 });
    await page.evaluate(() => refresh());
    await page.waitForSelector('#sync-warning');
    assert.equal(await page.getAttribute('#status','data-state'), 'stale');
    assert.equal(await page.isVisible('#linked-account'), false);
    assert.equal(await page.isVisible('#worker-activity'), false);
    assert.equal(await page.isDisabled('#disconnect'), true);
    await checkLayout();
    await page.click('#retry-session');
    await page.waitForSelector('#status[data-state=connected]');
    assert.equal(await page.isVisible('#sync-warning'), false);
    assert.equal(await page.isVisible('#linked-account'), true);
    assert.equal(await page.isEnabled('#disconnect'), true);
    assert.match(await page.textContent('#worker-health'), /105 MB/);
    for (const id of ['imageAI', 'voiceReplies']) {
      assert.equal(await page.isDisabled('#' + id), true);
      assert.equal(await page.isChecked('#' + id), false);
    }
    const mediaSaved = page.waitForResponse('**/api/settings');
    const mediaPatch = await page.evaluate(() => {
      for (const id of ['autoReply', 'imageAI', 'voiceReplies']) {
        const input = document.getElementById(id);
        if (input.disabled) throw Error(id + ' unexpectedly disabled');
        input.click();
      }
      return {autoReply:true, imageAI:true, voiceReplies:true};
    });
    assert.deepEqual((await mediaSaved).request().postDataJSON(), mediaPatch);
    await page.waitForFunction(() => !settingsSaving);
    assert.ok(await page.isChecked('#voiceReplies'));
    assert.ok(await page.isChecked('#imageAI'));
    const modeSaved = page.waitForResponse('**/api/settings');
    await page.selectOption('#command-mode', 'private');
    assert.deepEqual((await modeSaved).request().postDataJSON(), { mode: 'private' });
    await page.waitForFunction(() => !settingsSaving);
    assert.equal(settings.mode, 'private');
    const personaSaved = page.waitForResponse('**/api/settings');
    await page.fill('#aiPersona', 'Name: Ama. Be friendly.');
    await page.click('.persona-pill:text("Casual Pidgin")');
    await personaSaved;
    await page.waitForFunction(() => !settingsSaving);
    assert.match(settings.aiSystemPrompt, /^Name: Ama\. .*Pidgin/);
    // A WhatsApp command changed these after the dashboard's last poll.
    settings.commandPrefix = '##';
    settings.voiceNotes = false;
    const saved = page.waitForResponse('**/api/settings');
    await page.fill('#statusReactionEmojis', '🇬🇭, 1️⃣');
    const patch = (await saved).request().postDataJSON();
    assert.deepEqual(settings.statusReaction, ['🇬🇭', '1️⃣']);
    assert.equal(settings.voiceNotes, false);
    assert.equal(settings.commandPrefix, '##');
    assert.deepEqual(Object.keys(patch), ['statusReaction']);
    await page.waitForFunction(() => document.getElementById('commandPrefix').value === '##');
    await page.fill('#statusReactionEmojis', 'invalid');
    await page.waitForSelector('#reaction-error');
    assert.deepEqual(settings.statusReaction, ['🇬🇭', '1️⃣']);
    const toggled = page.waitForResponse('**/api/settings');
    await page.click('label:has(#autoStatusView)');
    assert.equal(await page.isDisabled('#statusReact'), true);

    await toggled;
    assert.equal(settings.autoStatusView, false);
    await page.waitForSelector('#save-status:text("Other settings saved")');
    assert.equal(await page.inputValue('#statusReactionEmojis'), 'invalid');
    const enabled = page.waitForResponse('**/api/settings');
    await page.click('label:has(#autoStatusView)');
    await page.locator('#statusReactionEmojis').selectText();
    await enabled;
    await page.waitForSelector('#save-status:text("Other settings saved")');
    const selection = await page.locator('#statusReactionEmojis').evaluate(input =>
      input.value.slice(input.selectionStart, input.selectionEnd));
    assert.equal(selection, 'invalid', 'unrelated saves must preserve the draft selection');
    await page.fill('#statusReactionEmojis', '💙');
    await page.waitForSelector('#save-status:text-is("Saved")');
    assert.deepEqual(settings.statusReaction, ['💙']);
    // A proxy can return an HTML login or maintenance page with status 200.
    await page.route('**/api/settings', route => route.fulfill({ contentType: 'text/html', body: '<html>offline</html>' }), { times: 1 });
    await page.fill('#commandPrefix', '!!');
    await page.waitForSelector('#save-status.error');
    await page.evaluate(() => refresh());
    assert.equal(await page.inputValue('#commandPrefix'), '!!');
    assert.equal(await page.isEnabled('#save-settings'), true);
    await page.click('#save-settings');
    await page.waitForSelector('#save-status:text-is("Saved")');
    assert.equal(settings.commandPrefix, '!!');

    // Keep an edit to the same control while a previous save is pending.
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/api/settings', async route => { await pending; await route.continue(); }, { times: 1 });
    const first = page.waitForRequest('**/api/settings');
    await page.fill('#commandPrefix', '#');
    await first;
    await page.fill('#commandPrefix', '?');
    const second = page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().postDataJSON().commandPrefix === '?');
    release();
    await second;
    await page.waitForSelector('#save-status:text-is("Saved")');
    assert.equal(settings.commandPrefix, '?');
    await page.goto(base + '/admin');
    await page.click('.admin-jump a[href="#members"]');
    assert.equal(new URL(page.url()).hash,'#members');
    await page.evaluate(() => history.replaceState(null,'',location.pathname));
    await page.waitForSelector('#admin-users .admin-user-card');
    await page.click('#test-admin-groq');
    await page.waitForSelector('#groq-test-result:text("offline-model")');
    await page.waitForSelector('#notifications-list .admin-user-card');
    await checkLayout();
    await page.setViewportSize({ width: 320, height: 640 });
    const extend = page.getByRole('button', { name: 'Extend rental' });
    await extend.click();
    assert.equal(await page.isVisible('#rental-modal'), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'rental-modal-days');
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#rental-modal'), false);
    assert.equal(await extend.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(errors, []);
    await page.route('**/api/logout', route => route.fulfill({ status: 503, json: { error: 'Offline' } }));
    await page.click('#admin-signout');
    await page.waitForSelector('#admin-message.error');
    assert.equal(page.url(), base + '/admin');
    await page.close();
    await checkServer(browser);
    console.log('Frontend checks passed in ' + engine);
  } finally {
    await browser?.close();
    server.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
