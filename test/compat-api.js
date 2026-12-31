'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

let PORT = 39922;
let BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
    if (cond) { passed++; console.log(`  ok  ${name}`); }
    else { failed++; console.error(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

function request(method, urlPath, { headers = {}, body, localAddress } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlPath, BASE);
        const req = http.request(u, { method, headers, localAddress }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: data, json });
            });
        });
        req.on('error', reject);
        if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
    });
}

function jar(res) {
    const raw = res.headers['set-cookie'] || [];
    const map = new Map();
    for (const c of raw) {
        const pair = c.split(';')[0];
        const idx = pair.indexOf('=');
        if (idx !== -1) {
            map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
        }
    }
    return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function csrf(res) {
    const raw = res.headers['set-cookie'] || [];
    let tok = '';
    for (const c of raw) {
        const m = c.match(/^av_csrf=([^;]*)/);
        if (m) tok = decodeURIComponent(m[1]);
    }
    return tok;
}

(async () => {
    console.log('\nv2 SPA compat API bridge (lib/compat-api.js)');

    PORT = await freePort();
    BASE = `http://127.0.0.1:${PORT}`;
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-compat-'));
    const legacy = path.join(sessionDir, 'sessions');
    fs.mkdirSync(legacy);
    const legacyLogin = 'previous-session-id.json';
    fs.writeFileSync(path.join(legacy, legacyLogin), JSON.stringify({ expires: Date.now() + 600000, sess: { cookie: {}, csrf: 'old' } }));
    fs.writeFileSync(path.join(legacy, 'session-device.json'), '{"key":"whatsapp"}');
    fs.writeFileSync(path.join(sessionDir, 'announcement.json'), JSON.stringify({ text: 'old private copy', ts: Date.now() }));
    const child = spawn(process.execPath, [path.join(ROOT, 'autoviewer.js')], {
        env: { ...process.env, PORT: String(PORT), SESSION_DIR: sessionDir, NODE_ENV: 'development', DOTENV_QUIET: 'true', AV_NO_AUTOSTART: '1', GROQ_API_KEY: '', ADMIN_USERNAMES: '', INVITE_CODE: 'TEST', COOKIE_SECURE: 'false', CONFIG_ENV_FILES: path.join(sessionDir, 'missing.env') },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    let up = false;
    for (let i = 0; i < 40; i++) {
        await wait(250);
        try {
            const r = await request('GET', '/health');
            if (r.status === 200) { up = true; break; }
        } catch {}
    }
    if (!up) {
        child.kill('SIGKILL');
        console.error('  FAIL server did not boot');
        process.exit(1);
    }

    try {
        // 1. GET /api/public-settings
        let r = await request('GET', '/api/public-settings');
        check('GET /api/public-settings returns ok', r.status === 200 && r.json && r.json.ok === true);

        // 2. Initial visit to / to get csrf + session cookies
        r = await request('GET', '/');
        let cookie = jar(r);
        let token = csrf(r);
        check('initial GET / provides csrf cookie', !!token);

        // 3. POST /api/register (first account -> admin)
        r = await request('POST', '/api/register', {
            headers: { 'Content-Type': 'application/json', 'Cookie': cookie, 'X-CSRF-Token': token },
            body: { username: 'testadmin', password: 'Passw0rd123' }
        });
        check('POST /api/register creates admin', r.status === 201 && r.json && r.json.ok === true && r.json.isAdmin === true);
        const adminCookie = jar(r) || cookie;
        token = csrf(r) || token;

        // 4. GET /api/session
        r = await request('GET', '/api/session', { headers: { 'Cookie': adminCookie } });
        check('GET /api/session returns user session', r.status === 200 && r.json && r.json.userId === 'testadmin' && r.json.isAdmin === true);
        check('GET /api/session contains settings', r.json && r.json.settings && typeof r.json.settings === 'object');

        const usersFile = path.join(sessionDir, 'users.json');
        const originalUsers = fs.readFileSync(usersFile);
        fs.writeFileSync(usersFile, '{');
        assert.equal((await request('GET', '/readyz')).status, 503);
        assert.equal((await request('GET', '/livez')).status, 200);
        fs.writeFileSync(usersFile, originalUsers);
        assert.equal((await request('GET', '/readyz')).status, 200);
        const legacyUsers = JSON.parse(originalUsers);
        delete legacyUsers.testadmin.antideleteMsg;
        delete legacyUsers.testadmin.antideleteStatus;
        delete legacyUsers.testadmin.voiceNotes;
        delete legacyUsers.testadmin.reactEmojis;
        Object.assign(legacyUsers.testadmin, { antidelete: false, autoreply: true });
        fs.writeFileSync(usersFile, JSON.stringify(legacyUsers));
        const legacySettings = (await request('GET', '/api/session', { headers: { Cookie: adminCookie } })).json.settings;
        assert.equal(legacySettings.recoverDeleted, false);
        assert.equal(legacySettings.recoverDeletedStatus, false);
        assert.equal(legacySettings.recoverDeletedMedia, false);
        assert.equal(legacySettings.voiceNotes, false);
        assert.deepEqual(legacySettings.statusReaction, JSON.parse(originalUsers).testadmin.reactEmojis.split(','));
        fs.writeFileSync(usersFile, originalUsers);
        const webDir = path.join(sessionDir, 'web-sessions');
        assert.equal(JSON.parse(fs.readFileSync(path.join(webDir, legacyLogin))).sess.csrf, 'old');
        assert.ok(fs.existsSync(path.join(legacy, 'session-device.json')));
        assert.ok(!fs.existsSync(path.join(legacy, legacyLogin)));
        fs.unlinkSync(path.join(legacy, 'session-device.json'));
        const admin = { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': token };
        // Members and the administrator use distinct local clients so a busy
        // combined test does not consume one client's entire write quota.
        const call = (headers, method, url, body) => request(method, url, {
            headers, body, localAddress: headers === admin ? '127.0.0.2' : '127.0.0.1'
        });
        const register = async (username, invite) => {
            const anon = await request('GET', '/api/csrf');
            const result = await call({ 'Content-Type': 'application/json', Cookie: jar(anon), 'X-CSRF-Token': csrf(anon) },
                'POST', '/api/register', { username, invite, password: 'TestPass123' });
            return { status: result.status, headers: { Cookie: jar(result), 'X-CSRF-Token': csrf(result), 'Content-Type': 'application/json' } };
        };
        const invite = await call(admin, 'POST', '/api/admin/invites', { expiresInHours: 1 });
        assert.equal(invite.status, 200);
        assert.equal(invite.json.invite.maxUses, 1);
        assert.equal(invite.json.invite.expiresAt - invite.json.invite.createdAt, 3600000);
        const member = await register('sessions', invite.json.code);
        assert.equal(member.status, 201);
        assert.equal((await call(member.headers, 'GET', '/api/groq-test')).status, 403);
        assert.equal((await register('reuse', invite.json.code)).status, 403);
        assert.equal((await call(admin, 'POST', '/api/admin/invites', { expiresInHours: -1 })).status, 400);
        check('hourly dashboard invite expires precisely and permits a single signup', true);

        const recipient = await register('all', 'TEST');
        assert.equal(recipient.status, 201);
        const inbox = async headers => (await call(headers, 'GET', '/api/notifications')).json.notifications;
        assert.deepEqual(await inbox(member.headers), []);
        assert.equal((await call(member.headers, 'GET', '/api/status')).json.announcement, null);
        const notify = (targetUserId, message) => call(admin, 'POST', '/api/admin/notifications',
            { title: 'Update', message, targetUserId, sendWhatsapp: false });
        for (const invalid of [{ direct: true }, { direct: true, targetUserId: '' }, { sendWhatsapp: 'false' }, { title: ['bad'] }]) {
            const result = await call(admin, 'POST', '/api/admin/notifications', {
                title: 'Update', message: 'invalid notice', sendWhatsapp: false, ...invalid
            });
            assert.equal(result.status, 400);
        }
        assert.deepEqual(await inbox(member.headers), []);
        const privateNotice = await notify('all', 'only for user named all');
        assert.equal(privateNotice.status, 201);
        const privateId = privateNotice.json.notification.id;
        assert.deepEqual((await inbox(recipient.headers)).map(n => n.id), [privateId]);
        assert.deepEqual(await inbox(member.headers), []);
        assert.equal((await call(member.headers, 'POST', '/api/notifications/' + privateId + '/dismiss', {})).status, 404);
        assert.equal((await call(member.headers, 'GET', '/api/status')).json.announcement, null);
        assert.equal((await notify('missing', 'private')).status, 400);
        const broadcast = await notify(null, 'Public update');
        assert.equal(broadcast.status, 201);
        await notify('sessions', 'Only sessions');
        assert.equal((await call(recipient.headers, 'GET', '/api/status')).json.announcement, 'Public update');
        assert.deepEqual((await inbox(admin)).map(n => n.message), ['Public update']);
        assert.equal((await call(admin, 'DELETE', '/api/admin/notifications/' + broadcast.json.notification.id)).status, 200);
        assert.equal((await call(member.headers, 'GET', '/api/status')).json.announcement, null);
        check('targeted messages, broadcasts, legacy announcements and dismissals respect their audiences', true);

        const before = fs.readdirSync(webDir).sort();
        fs.writeFileSync(path.join(legacy, 'creds.json'), '{}');
        assert.equal((await call(admin, 'DELETE', '/api/admin/users/sessions/bot')).status, 200);
        assert.ok(!fs.existsSync(legacy));
        assert.deepEqual(fs.readdirSync(webDir).sort(), before);
        assert.equal((await call(admin, 'DELETE', '/api/admin/users/sessions')).status, 200);
        assert.equal((await call(member.headers, 'GET', '/api/session')).status, 401);
        const replacement = await register('sessions', 'TEST');
        assert.equal(replacement.status, 201);
        assert.deepEqual(await inbox(replacement.headers), []);
        assert.equal((await call(recipient.headers, 'GET', '/api/session')).status, 200);
        assert.equal((await call(admin, 'DELETE', '/api/admin/users/constructor/bot')).status, 404);
        check('legacy web logins survive unlink and recycled usernames cannot access old messages', true);

        // An explicitly selected self mode must stay self even with a listed admin.
        const listed = JSON.parse(fs.readFileSync(usersFile));
        listed.testadmin.admins = ['15550000001'];
        fs.writeFileSync(usersFile, JSON.stringify(listed));
        // 5. PATCH /api/settings
        r = await request('PATCH', '/api/settings', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { recoverDeletedMedia: false, mode: 'private', autoStatusView: false, presence: 'online', statusReaction: ['🔥', '💙'], groupChatAI: true, commandPrefix: '!', voiceNotes: true, imageAI: true, voiceReplies: true }
        });
        assert.equal(r.json.settings.mode, 'private');
        assert.equal(r.json.settings.recoverDeleted, false);
        assert.equal(r.json.settings.recoverDeletedStatus, false);
        const persisted = JSON.parse(fs.readFileSync(usersFile)).testadmin;
        assert.equal(persisted.antideleteMsg, false);
        assert.equal(persisted.antideleteStatus, false);
        assert.equal(r.json.settings.imageAI, true);
        assert.equal(r.json.settings.voiceReplies, true);
        assert.equal((await call(admin, 'GET', '/api/session')).json.settings.mode, 'private');
        check('PATCH /api/settings saves settings', r.status === 200 && r.json && r.json.ok === true && r.json.settings.autoStatusView === false && r.json.settings.groupChatAI === true && r.json.settings.commandPrefix === '!' && r.json.settings.presence === 'online');

        r = await request('PATCH', '/api/settings', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { mode: 'public', presence: 'auto', recoverDeletedMedia: true, recoverDeletedStatus: false }
        });
        assert.equal(r.json.settings.mode, 'public');
        assert.equal(r.json.settings.recoverDeleted, true);
        assert.equal(r.json.settings.recoverDeletedStatus, false);
        assert.equal((await call(admin, 'GET', '/api/session')).json.settings.mode, 'public');
        check('PATCH /api/settings handles auto presence', r.status === 200 && r.json && r.json.settings.presence === 'auto' && r.json.settings.ghostMode === false);

        r = await request('PATCH', '/api/settings', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { mode: 'self', presence: 'off' }
        });
        assert.equal(r.json.settings.mode, 'self');
        assert.equal((await call(admin, 'GET', '/api/session')).json.settings.mode, 'self');
        check('PATCH /api/settings handles ghost mode off', r.status === 200 && r.json && r.json.settings.presence === 'off' && r.json.settings.ghostMode === true);

        const patch = body => call(admin, 'PATCH', '/api/settings', body);
        for (const bad of [{ statusReact: 'false' }, { commandPrefix: 'abc' }, { statusReaction: ['bad'] }, { presence: 'bad' }, { chatAI: true, presence: 'online' }]) {
            assert.equal((await patch(bad)).status, 400);
        }
        const updated = await patch({ statusReact: false, statusReaction: [], groupAdminTools: true, antiLink: true });
        assert.equal(updated.json.settings.presence, 'off');
        assert.deepEqual(updated.json.settings.statusReaction, ['🔥','💙']);
        assert.equal(updated.json.settings.antiLink, true);
        assert.equal((await patch({ groupAdminTools: false })).json.settings.antiLink, false);
        assert.equal((await call(admin, 'POST', '/settings/toggle', { feature: 'autoreply' })).status, 400);
        assert.equal((await call(admin, 'POST', '/settings/update-emojis', { emojis: '🇬🇭, 1️⃣' })).status, 200);
        assert.deepEqual((await call(admin, 'GET', '/api/session')).json.settings.statusReaction, ['🇬🇭', '1️⃣']);
        assert.equal((await patch({ chatAI: false, autoReply: true })).status, 400);
        const key = 'fixture-groq-value';
        const saveKey = await call(admin, 'POST', '/api/admin/settings', { groqApiKey: key });
        assert.equal(saveKey.json.groqConfigured, true);
        assert.ok(!saveKey.body.includes(key));
        assert.ok(!(await call(admin, 'GET', '/api/admin/settings')).body.includes(key));
        assert.equal((await patch({ chatAI: true })).status, 200);
        assert.equal((await call(admin, 'POST', '/api/admin/settings', { groqApiKey: '' })).json.groqConfigured, false);
        check('settings validate atomically, preserve emoji choices and keep Groq keys private', true);

        // 6. Notifications: GET, POST (admin), dismiss
        r = await request('POST', '/api/admin/notifications', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { title: 'Welcome', message: 'Hello from test', type: 'info' }
        });
        check('POST /api/admin/notifications creates notif', r.status === 201 && r.json && r.json.ok === true);
        const notifId = r.json.notification.id;

        r = await request('GET', '/api/notifications', { headers: { 'Cookie': adminCookie } });
        check('GET /api/notifications returns list', r.status === 200 && r.json && Array.isArray(r.json.notifications) && r.json.notifications.some(n => n.id === notifId));

        r = await request('POST', `/api/notifications/${notifId}/dismiss`, {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: {}
        });
        check('POST /api/notifications/:id/dismiss ok', r.status === 200 && r.json && r.json.ok === true);

        // 7. Admin settings: GET and POST
        r = await request('GET', '/api/admin/settings', { headers: { 'Cookie': adminCookie } });
        check('GET /api/admin/settings returns ok', r.status === 200 && r.json && r.json.ok === true);

        r = await request('POST', '/api/admin/settings', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { adminWhatsApp: '233550001122' }
        });
        check('POST /api/admin/settings saves admin WhatsApp', r.status === 200 && r.json && r.json.adminWhatsApp === '233550001122');

        // Check that public settings now reflects the new admin WhatsApp
        r = await request('GET', '/api/public-settings');
        check('GET /api/public-settings updated', r.json && r.json.adminWhatsApp === '233550001122');

        const settingsFile = path.join(sessionDir, 'app_settings.json');
        fs.writeFileSync(settingsFile, JSON.stringify({ admin_whatsapp: '233550001123' }));
        assert.equal((await call(admin, 'PATCH', '/api/admin/settings', { adminWhatsApp: 'not a number' })).status, 400);
        assert.equal((await request('GET', '/api/public-settings')).json.adminWhatsApp, '233550001123');
        assert.equal((await call(admin, 'PATCH', '/api/admin/settings', { adminWhatsApp: '' })).status, 200);
        assert.equal((await request('GET', '/api/public-settings')).json.adminWhatsApp, null);
        check('cleared contact stays cleared after reloading legacy settings', true);

        const updateMember = body => call(admin, 'PATCH', '/api/admin/users/sessions', body);
        for (const bad of [{ enabled: 'false' }, { isAdmin: 'false' }, { unknown: true }, {}, { rentalDays: 0 }]) {
            assert.equal((await updateMember(bad)).status, 400);
        }
        const users = JSON.parse(fs.readFileSync(usersFile));
        users.sessions.rentalExpiresAt = Date.now() - 1000;
        fs.writeFileSync(usersFile, JSON.stringify(users));
        assert.equal((await updateMember({ enabled: true })).status, 403);
        assert.equal((await call(replacement.headers, 'POST', '/bot/start', {})).status, 403);
        assert.equal((await call(replacement.headers, 'POST', '/api/session/connect', {})).status, 403);
        assert.equal((await updateMember({ rentalDays: 1, enabled: true })).status, 200);
        assert.equal((await call(replacement.headers, 'GET', '/api/session')).json.rentalExpired, false);
        assert.equal((await updateMember({ enabled: false })).status, 200);
        check('renewing and starting an expired account works in one request', true);
        const audit = (await call(admin, 'GET', '/api/admin/audit')).json.entries;
        const changes = audit.filter(entry => entry.actor === 'testadmin' && entry.details.target === 'sessions');
        for (const action of ['admin.bot.unlink', 'admin.user.delete', 'admin.user.update']) {
            assert.ok(changes.some(entry => entry.action === action), action);
        }
        assert.deepEqual(changes.filter(entry => entry.action === 'admin.user.update').map(entry => entry.details.fields),
            [['rentalDays', 'enabled'], ['enabled']]);
        check('audit records successful account changes and excludes rejected updates', true);
        const running = () => JSON.parse(fs.readFileSync(usersFile)).sessions.running;
        const failWrite = usersFile + '.tmp.' + child.pid;
        fs.mkdirSync(failWrite);
        try {
            assert.equal((await call(replacement.headers, 'POST', '/bot/start', {})).status, 503);
            assert.equal(running(), false);
            assert.equal((await call(replacement.headers, 'GET', '/api/session')).json.status, 'disconnected');
        } finally { fs.rmdirSync(failWrite); }
        fs.writeFileSync(failWrite, 'interrupted save');

        assert.equal((await call(replacement.headers, 'POST', '/bot/start', {})).status, 200);
        assert.equal(running(), true);
        assert.equal((await call(admin, 'POST', '/api/admin/bot/restart', { username: 'sessions' })).status, 200);
        assert.equal((await call(admin, 'POST', '/api/admin/bot/stop', { username: 'sessions' })).status, 200);
        assert.equal(running(), false);
        check('failed storage blocks a worker start and subsequent restarts and stops persist', true);

        const reminder = (await inbox(replacement.headers)).find(item => item.id.startsWith('renew-'));
        assert.match(reminder.title, /24 hours/);
        assert.equal((await call(recipient.headers, 'POST', '/api/notifications/' + reminder.id + '/dismiss', {})).status, 404);
        assert.equal((await call(replacement.headers, 'POST', '/api/notifications/' + reminder.id + '/dismiss', {})).status, 200);
        assert.ok(!(await inbox(replacement.headers)).some(n => n.id === reminder.id));
        const { expiryReminder } = require('../lib/account-policy');
        const expiring = {createdAt:1, rentalExpiresAt:10*86400000};
        const stages = [3,7,9].map(day => expiryReminder(expiring,day*86400000).id);
        assert.equal(new Set(stages).size,3);
        assert.equal(expiryReminder(expiring,0),null);
        assert.equal(expiryReminder(expiring,expiring.rentalExpiresAt),null);
        assert.equal(expiryReminder({...expiring,isAdmin:true},9*86400000),null);
        check('renewal reminders are private, dismissible and advance at 7, 3 and 1 days',true);

        const devices = (await call(replacement.headers,'GET','/api/sessions')).json.sessions;
        const own = devices.find(item => item.current).id;
        assert.equal((await call(admin,'DELETE','/api/sessions/' + own)).status,404);
        assert.equal((await call(replacement.headers,'DELETE','/api/sessions/' + own)).status,409);
        check('devices cannot revoke their own session or another account', true);

        assert.equal((await updateMember({blockedFeatures:['unknown']})).status,400);
        assert.equal((await updateMember({blockedFeatures:['autostatus','publicCommands']})).status,200);
        const settings = (await call(replacement.headers,'GET','/api/session')).json.settings;
        assert.equal(settings.autoStatusView,false);
        for (const body of [{mode:'public'},{autoStatusView:true}]) {
            assert.equal((await call(replacement.headers,'PATCH','/api/settings',body)).status,403);
        }
        assert.equal((await call(replacement.headers,'POST','/settings/toggle',{feature:'autostatus'})).status,403);
        assert.equal((await updateMember({permissions:{anticall:'false'}})).status,400);
        assert.equal((await updateMember({permissions:{unknown:true}})).status,400);
        const staleEdit = await call({...admin, 'X-Account-Created':'123'},'PATCH','/api/admin/users/sessions',{permissions:{autostatus:true}});
        assert.equal(staleEdit.status,409);
        assert.equal((await updateMember({permissions:{anticall:false}})).status,200);
        assert.equal((await updateMember({permissions:{publicCommands:true}})).status,200);
        const merged = (await call(replacement.headers,'GET','/api/session')).json.blockedFeatures;
        assert.deepEqual(merged.sort(),['anticall','autostatus']);
        check('permission edits preserve unrelated changes and reject stale identities', true);
        assert.equal((await updateMember({blockedFeatures:[]})).status,200);
        assert.equal((await call(replacement.headers,'PATCH','/api/settings',{autoStatusView:true})).status,200);
        check('feature restrictions apply to dashboard settings, legacy toggles and public mode', true);

        assert.equal((await call(admin,'PATCH','/api/admin/users/testadmin',{suspended:true})).status,403);
        assert.equal((await updateMember({enabled:true})).status,200);
        assert.equal((await updateMember({suspended:true})).status,200);
        assert.equal(running(),false);
        assert.equal((await updateMember({enabled:true})).status,403);
        assert.equal((await call(admin,'POST','/api/admin/bot/restart',{username:'sessions'})).status,403);
        const anonLogin = await request('GET','/api/csrf');
        const loginMember = () => call({'Content-Type':'application/json',Cookie:jar(anonLogin),'X-CSRF-Token':csrf(anonLogin)},
            'POST','/api/login',{username:'sessions',password:'TestPass123'});
        assert.equal((await loginMember()).status,401);
        assert.equal((await updateMember({suspended:false})).status,200);
        assert.equal((await call(replacement.headers,'GET','/api/session')).status,401);
        assert.equal((await loginMember()).status,200);
        assert.equal(running(),false);
        check('suspension stops workers and invalidates logins even after restoration',true);

        // 8. Admin user operations (PATCH rentalDays, enabled, DELETE)
        r = await request('PATCH', '/api/admin/users/testadmin', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { rentalDays: 14 }
        });
        check('PATCH /api/admin/users/:userId updates rental', r.status === 200 && r.json && r.json.ok === true);

        r = await request('GET', '/api/session', { headers: { 'Cookie': adminCookie } });
        check('GET /api/session reflects rental updates', r.status === 200 && r.json && r.json.rentalDays > 0 && r.json.rentalExpiresAt);

        r = await request('PATCH', '/api/admin/users/testadmin', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: { enabled: false }
        });
        check('PATCH /api/admin/users/:userId toggles enabled', r.status === 200 && r.json && r.json.ok === true);

        // 9. POST /api/logout
        r = await request('POST', '/api/logout', {
            headers: { 'Content-Type': 'application/json', 'Cookie': adminCookie, 'X-CSRF-Token': token },
            body: {}
        });
        check('POST /api/logout returns ok', r.status === 200 && r.json && r.json.ok === true);

        // 10. POST /api/login with JSON
        r = await request('GET', '/');
        const preLoginCookie = jar(r);
        const preLoginToken = csrf(r);
        r = await request('POST', '/api/login', {
            headers: { 'Content-Type': 'application/json', 'Cookie': preLoginCookie, 'X-CSRF-Token': preLoginToken },
            body: { username: 'testadmin', password: 'Passw0rd123' }
        });
        check('POST /api/login succeeds with valid credentials', r.status === 200 && r.json && r.json.ok === true);
        const loggedInCookie = jar(r);
        const loggedInToken = csrf(r);

        // 11. Static frontend assets served directly by backend
        r = await request('GET', '/app.js');
        check('GET /app.js served directly', r.status === 200 && /javascript/.test(r.headers['content-type'] || '') && r.body.includes('settingsDirty'));

        r = await request('GET', '/styles.css');
        check('GET /styles.css served directly', r.status === 200 && /css/.test(r.headers['content-type'] || '') && r.body.includes(':root'));

        r = await request('GET', '/brand.svg');
        check('GET /brand.svg served directly', r.status === 200 && /svg/.test(r.headers['content-type'] || ''));

        r = await request('GET', '/index.html');
        check('GET /index.html served directly', r.status === 200 && /<!doctype html>/i.test(r.body));

        r = await request('GET', '/register.html');
        check('GET /register.html served directly', r.status === 200 && /<!doctype html>/i.test(r.body));

        // 12. Pairing code validation and connection
        for (const phoneNumber of ['0550001122', 'letters', 233550001122]) {
            const bad = await request('POST', '/api/session/connect', {
                headers: { 'Content-Type': 'application/json', 'Cookie': loggedInCookie, 'X-CSRF-Token': loggedInToken },
                body: { phoneNumber }
            });
            check('POST /api/session/connect rejects malformed phone', bad.status === 400);
        }
        r = await request('POST', '/api/session/connect', {
            headers: { 'Content-Type': 'application/json', 'Cookie': loggedInCookie, 'X-CSRF-Token': loggedInToken },
            body: { phoneNumber: '123' }
        });
        check('POST /api/session/connect rejects invalid phone', r.status === 400 && r.json && r.json.error);

        r = await request('POST', '/api/session/connect', {
            headers: { 'Content-Type': 'application/json', 'Cookie': loggedInCookie, 'X-CSRF-Token': loggedInToken },
            body: { phoneNumber: '233550001122' }
        });
        check('POST /api/session/connect accepts valid phone', r.status === 202 && r.json && r.json.mode === 'pairing');
        const signedIn = { 'Content-Type': 'application/json', Cookie: loggedInCookie, 'X-CSRF-Token': loggedInToken };
        const status = (await call(signedIn, 'GET', '/api/session')).json.status;
        assert.equal(status, 'pairing');
        const accounts = (await call(signedIn, 'GET', '/api/admin/users')).json.users;
        assert.equal(accounts.find(user => user.username === 'testadmin').status, status);
        assert.equal((await call(signedIn, 'POST', '/api/session/disconnect', {})).status, 200);
        assert.equal((await call(signedIn, 'GET', '/api/session')).json.status, 'disconnected');
        check('admin and user see the same pairing state and a completed stop', true);

    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
        }
        try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
