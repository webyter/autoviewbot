'use strict';

// Exercise the real session cookies, CSRF, account data and HTTP headers.
// All accounts are disposable. No pairing or external delivery is requested.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = async function checkServer(browser) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-browser-'));
  const server = spawn(process.execPath, [path.resolve(__dirname, '../autoviewer.js')], {
    env: {
      PATH: process.env.PATH, PORT: String(port), SESSION_DIR: dir,
      CONFIG_ENV_FILES: path.join(dir, 'none'), COOKIE_SECURE: 'false',
      AV_NO_AUTOSTART: '1', NODE_ENV: 'development'
    },
    stdio: 'ignore'
  });
  const errors = [];
  const contexts = [];
  async function newPage() {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    contexts.push(context);
    context.setDefaultTimeout(8000);
    context.on('page', page => {
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => {
        if (/Content Security Policy|Content-Security-Policy/i.test(m.text())) errors.push(m.text());
      });
    });
    return context.newPage();
  }

  async function register(page, name, url) {
    await page.goto(url);
    await page.fill('#register-username', name);
    await page.fill('#register-password', 'example123');
    await page.fill('#confirm-password', 'example123');
    await page.click('#register-submit');
    await page.waitForSelector('#workspace');
  }
  try {
    let up = false;
    for (let i = 0; i < 80 && server.exitCode === null; i++) {
      try {
        if ((await fetch(base + '/health')).ok) { up = true; break; }
      } catch { /* wait for startup */ }
      await delay(100);
    }
    assert.ok(up, 'local dashboard server failed to start');
    const admin = await newPage();
    await register(admin, 'admin01', base + '/register');
    await admin.click('#admin-nav');
    await admin.waitForSelector('#admin-users .admin-user-card');
    await admin.fill('#admin-whatsapp', '+1 202 555 0123');
    const contact = admin.waitForResponse(r => r.url().endsWith('/api/admin/settings') && r.request().method() === 'POST');
    await admin.press('#admin-whatsapp', 'Enter');
    assert.equal((await contact).status(), 200);
    await admin.click('#create-invite');
    await admin.waitForSelector('#invite-code');
    const link = await admin.innerText('#invite-code');
    assert.equal(new URL(link).origin, base);
    const member = await newPage();
    await register(member, 'member01', link);
    assert.ok(await member.isHidden('#admin-nav'));
    await member.click('label:has(#autoReply)');
    await member.waitForSelector('#save-status:text-is("Saved with auto-reply off")');
    assert.ok(!await member.isChecked('#autoReply'));
    assert.ok(await member.isDisabled('#voiceNotes'));
    await member.click('label:has(#groupAdminTools)');
    await member.click('label:has(#antiLink)');
    await member.fill('#commandPrefix', '!!');
    await member.waitForSelector('#save-status:text-is("Saved")');
    await member.reload();
    await member.waitForSelector('#workspace');
    assert.equal(await member.inputValue('#commandPrefix'), '!!');
    assert.ok(await member.isChecked('#antiLink'));
    await member.click('label:has(#groupAdminTools)');
    await member.waitForSelector('#save-status:text-is("Saved")');
    assert.ok(await member.isDisabled('#antiLink'));
    assert.ok(!await member.isChecked('#antiLink'));

    await admin.click('#refresh-invites');
    await admin.waitForSelector('#invite-list .admin-role-badge:text-is("Used")');
    assert.ok(await admin.isHidden('#invite-result'));
    await admin.click('#refresh-users');
    await admin.waitForSelector('#admin-users .admin-user-name:text-is("member01")');
    await admin.selectOption('#notify-target', 'member01');
    await admin.uncheck('#notify-whatsapp');
    await admin.fill('#notify-title', 'Local test');
    await admin.fill('#notify-message', 'One\nTwo <b>plain text</b>');
    await admin.click('#send-notification');
    await admin.waitForSelector('#notifications-list .admin-user-card');
    await member.reload();
    await member.waitForSelector('.notification-text');
    assert.equal(await member.innerText('.notification-text'), 'One\nTwo <b>plain text</b>');
    await member.click('.notification-dismiss');
    await member.waitForSelector('#notifications-wrap', { state: 'hidden' });
    const notices = member.waitForResponse('**/api/notifications');
    await member.reload();
    await member.waitForSelector('#workspace');
    assert.deepEqual((await (await notices).json()).notifications, []);
    assert.ok(await member.isHidden('#notifications-wrap'));

    const secondLogin = await newPage();
    await secondLogin.goto(base);
    await secondLogin.fill('#username', 'member01');
    await secondLogin.fill('#password', 'example123');
    await secondLogin.click('[aria-controls="password"]');
    assert.equal(await secondLogin.getAttribute('#password','type'), 'text');
    await secondLogin.click('#login-button');
    await secondLogin.waitForSelector('#workspace');
    await member.click('.workspace-nav a[href="#account-section"]');
    await member.waitForSelector('#account-section');
    assert.equal(await member.textContent('#profile-user'), '@member01');
    assert.equal(await member.textContent('#profile-role'), 'Member');
    await member.fill('#profile-display', 'Ama Mensah');
    await member.click('#save-profile');
    await member.waitForSelector('#profile-result:text("Profile saved")');
    await member.reload();
    await member.waitForSelector('#profile-name:text("Ama Mensah")');
    await member.waitForFunction(() => {
      const top = document.getElementById('account-section').getBoundingClientRect().top;
      return top > 60 && top < 110;
    });
    if (process.env.AV_PREVIEW_DIR) await member.screenshot({path:path.join(process.env.AV_PREVIEW_DIR,'account.png')});
    await member.fill('#current-password', 'incorrect');
    await member.fill('#new-password', 'changed-example7');
    await member.fill('#confirm-new-password', 'changed-example7');
    await member.click('#change-password');
    await member.waitForSelector('#password-result:text("incorrect")');
    await member.fill('#current-password', 'example123');
    await member.click('#change-password');
    await member.waitForSelector('#password-result:text("Password changed")');
    assert.equal((await (await secondLogin.request.get(base + '/api/csrf')).json()).authenticated, false);
    assert.equal((await (await secondLogin.request.get(base + '/health')).json()).bots, undefined);
    assert.equal((await secondLogin.request.get(base + '/api/session')).status(), 401);
    assert.equal((await member.request.get(base + '/api/session')).status(), 200);
    await secondLogin.reload();
    await secondLogin.fill('#username', 'member01');
    await secondLogin.fill('#password', 'example123');
    await secondLogin.click('#login-button');
    await secondLogin.waitForSelector('#login-error:text("Invalid username or password")');
    await secondLogin.fill('#password', 'changed-example7');
    await secondLogin.click('#login-button');
    await secondLogin.waitForSelector('#workspace');
    await member.click('#device-panel summary');
    await member.waitForSelector('#device-list button');
    assert.equal(await member.locator('.device-row').count(),2);
    assert.match(await member.locator('.device-row').first().innerText(),/This browser/);
    await member.click('#device-list button');
    await member.waitForSelector('#device-list button',{state:'detached'});
    assert.equal((await secondLogin.request.get(base + '/api/session')).status(),401);
    assert.equal((await member.request.get(base + '/api/session')).status(),200);
    const device = path.join(dir,'member01','creds.json');
    fs.mkdirSync(path.dirname(device), {recursive:true});
    for (const invalid of ['{','{}','{"me":{"id":"15550000001@s.whatsapp.net"},"registered":true}']) {
      fs.writeFileSync(device,invalid);
      const pending = await (await member.request.get(base + '/api/session')).json();
      assert.equal(pending.hasLink,false);
      assert.equal(pending.linkState,'incomplete');
    }
    const bytes = n => ({type:'Buffer',data:Buffer.alloc(n,1).toString('base64')});
    fs.writeFileSync(device, JSON.stringify({
      me:{id:'15550000001:4@s.whatsapp.net'}, noiseKey:{private:bytes(32)}, signedIdentityKey:{private:bytes(32)},
      account:{details:bytes(10),accountSignature:bytes(64)}
    }));
    await member.evaluate(() => refresh());
    await member.click('#unlink-whatsapp');
    await member.click('#keep-link');
    assert.ok(fs.existsSync(device));
    assert.equal(await member.isVisible('#generate-qr'),false);
    assert.equal(await member.innerText('#connection-title'),'Bot stopped');
    assert.equal(await member.innerText('#restart-worker'),'Start bot');
    await member.click('#start-saved');
    await member.waitForSelector('#status[data-state=connecting]');
    assert.ok(fs.existsSync(device));
    await admin.click('#refresh-users');
    const account = admin.locator('#admin-users .admin-user-card').filter({hasText:'member01'});
    await account.locator('summary').click();
    assert.match(await account.innerText(), /Status viewing/);
    assert.ok(await account.getByText('Save permissions').isDisabled());
    await account.getByLabel('Allow Status viewing').uncheck();
    await admin.fill('#user-search','no-such-account');
    await admin.fill('#user-search','member01');
    assert.ok(await account.getByLabel('Allow Status viewing').isVisible());
    assert.ok(!await account.getByLabel('Allow Status viewing').isChecked());
    await admin.route('**/api/admin/users/member01', route => route.fulfill({
      status:503, json:{error:'Try later'}
    }), {times:1});
    await account.getByText('Save permissions').click();
    await admin.waitForSelector('#admin-message.error');
    assert.ok(!await account.getByLabel('Allow Status viewing').isChecked());
    const permissions = admin.waitForResponse('**/api/admin/users/member01');
    await account.getByText('Save permissions').click();
    assert.equal((await permissions).status(),200);
    assert.deepEqual((await permissions).request().postDataJSON(),{permissions:{autostatus:false}});
    await account.locator('summary:text("1 blocked")').waitFor();
    await member.evaluate(() => refresh());
    await member.waitForSelector('#autoStatusView:disabled',{state:'attached'});
    assert.ok(!await member.isChecked('#autoStatusView'));
    const restarted = admin.waitForResponse('**/api/admin/bot/restart');
    await account.locator('button:text("Restart worker")').click();
    assert.equal((await restarted).status(), 200);
    await member.evaluate(() => refresh());
    await member.click('#unlink-whatsapp');
    await member.click('#confirm-unlink');
    await member.waitForSelector('#session-result:text("Local link removed")');
    assert.ok(!fs.existsSync(device));
    const remaining = await (await member.request.get(base + '/api/session')).json();
    assert.equal(remaining.displayName, 'Ama Mensah');
    assert.equal(remaining.settings.commandPrefix, '!!');
    assert.equal(remaining.hasLink, false);
    assert.equal(remaining.status, 'disconnected');
    assert.ok(!JSON.stringify(remaining).includes('changed-example7'));

    // Log into a different account in a second tab of the same browser context.
    const other = await member.context().newPage();
    await other.goto(base);
    await other.click('#signout');
    await other.waitForSelector('#login');
    await other.fill('#username', 'admin01');
    await other.fill('#password', 'example123');
    await other.click('#login-button');
    await other.waitForSelector('#admin-nav');
    const deviceStatus = await member.evaluate(async () => {
      try { await window.sessionApi.api('/api/sessions'); return 200; }
      catch (error) { return error.status; }
    });
    assert.equal(deviceStatus,401,'stale tab cannot read another account’s browsers');
    const status = await member.evaluate(async () => {
      try { await window.sessionApi.api('/api/session'); return 200; }
      catch (error) { return error.status; }
    });
    assert.equal(status, 401, 'stale tab must not render the new account');
    admin.once('dialog', dialog => dialog.accept());
    await account.getByText('Suspend account').click();
    await account.getByText('Restore access').waitFor();
    await admin.selectOption('#account-filter','suspended');
    assert.equal(await admin.locator('#admin-users .admin-user-card').count(),1);
    await account.getByText('Restore access').click();
    await admin.waitForSelector('#admin-users .admin-empty');
    await admin.click('#theme-toggle');
    assert.equal(await admin.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await admin.click('#theme-toggle');
    assert.equal(await admin.evaluate(() => document.documentElement.dataset.theme), 'light');
    await admin.click('#refresh-audit');
    await admin.waitForSelector('#audit-list .audit-row');
    assert.equal(await admin.inputValue('#admin-max-instances'), '5');
    await admin.click('#admin-signout');
    await admin.waitForSelector('#login');
    assert.deepEqual(errors, []);
    console.log('Browser checks against the local dashboard server passed');
  } finally {
    try { await Promise.all(contexts.map(context => context.close())); }
    finally {
      if (server.exitCode === null && server.signalCode === null) {
        const exit = once(server, 'exit');
        server.kill('SIGTERM');
        const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
        try { await exit; } finally { clearTimeout(timer); }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
};
