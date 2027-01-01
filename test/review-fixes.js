'use strict';

// Regression tests for code-review and Anti-ViewOnce fixes across worker,
// media, store, backoff, Groq AI, group commands, session store, audit, and HTTP APIs.

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-review-fixes-'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  ok ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL ${name}: ${err.stack || err.message}`);
    }
}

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

(async () => {
    console.log('\nregression suite (review + Anti-ViewOnce fixes)');

    // 1. Anti-ViewOnce (bot_worker.js): withheld payload, empty mediaKey stub,
    //    nested ephemeral + ptvMessage reveal, dedup on append replay, thumbnail fallback.
    await test('Anti-ViewOnce handles withheld stubs, ptvMessage, thumbnail fallback, and deduplication', async () => {
        const prevSessionDir = process.env.SESSION_DIR;
        const prevNoAutostart = process.env.AV_NO_AUTOSTART;
        process.env.SESSION_DIR = path.join(temp, 'worker-avv');
        process.env.AV_NO_AUTOSTART = '1';
        fs.mkdirSync(process.env.SESSION_DIR, { recursive: true });

        const createAccount = require('../bot_worker');
        const ev = new EventEmitter();
        const ws = new EventEmitter();
        const sent = [];
        let downloadFailNext = false;
        let downloadCount = 0;
        const ownerJid = '15550000001@s.whatsapp.net';
        const senderJid = '15550000002@s.whatsapp.net';

        const sock = {
            ev,
            ws,
            user: { id: '90001:1@lid', name: 'Owner' },
            authState: { creds: { me: { id: '15550000001:1@s.whatsapp.net', lid: '90001:1@lid', name: 'Owner' }, registered: true } },
            sendMessage: async (jid, content) => {
                if (content.video?.url) {
                    assert.ok(fs.existsSync(content.video.url), 'temp video file must exist while sending');
                }
                sent.push({ jid, content });
                return { key: { id: 'sent-' + sent.length } };
            },
            sendPresenceUpdate: async () => {},
            profilePictureUrl: async () => null,
            end: async () => {}
        };

        let capturedSockOptions = null;
        const fakeBaileys = {
            makeWASocket: (opts) => { capturedSockOptions = opts; return sock; },
            useMultiFileAuthState: async () => ({ state: sock.authState, saveCreds: async () => {} }),
            DisconnectReason: { loggedOut: 401 },
            Browsers: {
                ubuntu: () => ['Ubuntu', 'Chrome', '1'],
                android: v => [v, 'Android', '']
            },
            isJidNewsletter: j => String(j || '').endsWith('@newsletter'),
            isLidUser: j => String(j || '').endsWith('@lid'),
            isPnUser: j => String(j || '').endsWith('@s.whatsapp.net'),
            jidNormalizedUser: j => String(j || '').replace(/:\d+@/, '@'),
            proto: { WebMessageInfo: { Status: { ERROR: 0, DELIVERY_ACK: 3, READ: 4, PLAYED: 5 }, StubType: { CIPHERTEXT: 2 } } },
            downloadContentFromMessage: async () => {
                downloadCount++;
                if (downloadFailNext) {
                    downloadFailNext = false;
                    throw new Error('CDN 500');
                }
                return Readable.from([Buffer.from('decrypted-video-bytes')]);
            }
        };

        delete process.env.AV_NO_AUTOSTART;
        const account = createAccount({
            userId: 'avvuser',
            send: () => {},
            exit: () => {},
            initialSettings: { antivv: true, autostatus: false, autoreply: false, mode: 'self' },
            loadLibrary: async () => fakeBaileys
        });
        try {
            await new Promise(r => setImmediate(r));
            assert.deepStrictEqual(capturedSockOptions?.browser, ['13', 'Android', ''], 'must default to Android companion identity for view-once delivery');
            assert.strictEqual(typeof capturedSockOptions?.getMessage, 'function', 'must wire getMessage to recovery cache');
            await ev.listeners('connection.update')[0]({ connection: 'open' });
            const upsert = ev.listeners('messages.upsert')[0];
            const nowSec = Math.floor(Date.now() / 1000);

            // (a) Withheld payload: key.isViewOnce === true and m.message is undefined
            await upsert({
                type: 'notify',
                messages: [{
                    key: { id: 'vo-withheld-1', remoteJid: senderJid, fromMe: false, isViewOnce: true },
                    message: undefined,
                    messageTimestamp: nowSec
                }]
            });
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(sent[0].jid, ownerJid);
            assert.match(sent[0].content.text, /withheld the media/i);

            // (b) Empty mediaKey stub: does NOT attempt download, sends withheld notice
            await upsert({
                type: 'notify',
                messages: [{
                    key: { id: 'vo-empty-key', remoteJid: senderJid, fromMe: false, isViewOnce: true },
                    message: { viewOnceMessageV2: { message: { imageMessage: { directPath: '/v/t62/stub', mediaKey: Buffer.alloc(0) } } } },
                    messageTimestamp: nowSec
                }]
            });
            assert.strictEqual(downloadCount, 0);
            assert.strictEqual(sent.length, 2);
            assert.match(sent[1].content.text, /withheld the media/i);

            // (c) Valid view-once ptvMessage inside ephemeralMessage -> viewOnceMessageV2 with messageContextInfo
            const validMsg = {
                key: { id: 'vo-ptv-1', remoteJid: senderJid, fromMe: false },
                message: {
                    messageContextInfo: { messageSecret: Buffer.alloc(32, 3) },
                    ephemeralMessage: {
                        message: {
                            viewOnceMessageV2: {
                                message: {
                                    ptvMessage: { directPath: '/v/t62/ptv', mediaKey: Buffer.alloc(32, 7), caption: 'secret note' }
                                }
                            }
                        }
                    }
                },
                messageTimestamp: nowSec
            };
            await upsert({ type: 'notify', messages: [validMsg] });
            assert.strictEqual(downloadCount, 1);
            assert.strictEqual(sent.length, 3);
            assert.strictEqual(sent[2].jid, ownerJid);
            assert.ok(sent[2].content.video?.url, 'ptvMessage must be revealed as video');
            assert.match(sent[2].content.caption, /secret note/);
            assert.ok(!fs.existsSync(sent[2].content.video.url), 'temp file must be cleaned up after send');
            const storedForRetry = await capturedSockOptions.getMessage({ id: 'vo-ptv-1' });
            assert.ok(storedForRetry?.messageContextInfo?.messageSecret, 'getMessage must return cached message with messageContextInfo.messageSecret');

            // (d) Replay of same key via append must be deduplicated
            await upsert({ type: 'append', messages: [validMsg] });
            assert.strictEqual(downloadCount, 1);
            assert.strictEqual(sent.length, 3);

            // (e) Download failure falls back to jpegThumbnail preview
            downloadFailNext = true;
            await upsert({
                type: 'notify',
                messages: [{
                    key: { id: 'vo-thumb-fallback', remoteJid: senderJid, fromMe: false },
                    message: {
                        viewOnceMessage: {
                            message: {
                                imageMessage: {
                                    directPath: '/v/t62/fail',
                                    mediaKey: Buffer.alloc(32, 9),
                                    jpegThumbnail: Buffer.from('thumb-jpeg')
                                }
                            }
                        }
                    },
                    messageTimestamp: nowSec
                }]
            });
            assert.strictEqual(sent.length, 4);
            assert.ok(Buffer.isBuffer(sent[3].content.image));
            assert.match(sent[3].content.caption, /preview/i);
        } finally {
            await account.stop();
            if (prevSessionDir === undefined) delete process.env.SESSION_DIR; else process.env.SESSION_DIR = prevSessionDir;
            if (prevNoAutostart === undefined) delete process.env.AV_NO_AUTOSTART; else process.env.AV_NO_AUTOSTART = prevNoAutostart;
        }
    });

    // 1b. .vv command: recovers stripped mediaKey via requestPlaceholderResend, preserves caption, and falls back to jpegThumbnail
    await test('.vv recovers stripped mediaKey via placeholder resend, preserves caption, and falls back to thumbnail', async () => {
        const vvCommand = require('../lib/commands/vv');
        const ev = new EventEmitter();
        const ownerJid = '15550000001@s.whatsapp.net';
        const senderJid = '15550000002@s.whatsapp.net';
        const sent = [];
        let failDownload = false;
        const sock = {
            ev,
            user: { id: ownerJid },
            requestPlaceholderResend: async (key) => {
                setImmediate(() => ev.emit('messages.upsert', {
                    messages: [{
                        key,
                        message: {
                            viewOnceMessageV2: {
                                message: {
                                    imageMessage: {
                                        directPath: '/v/t62/recovered',
                                        mediaKey: Buffer.alloc(32, 5),
                                        caption: 'original caption'
                                    }
                                }
                            }
                        }
                    }]
                }));
            }
        };
        const common = {
            fail: () => { throw new Error('unexpected fail()'); },
            send: async (to, content) => { sent.push({ to, content }); },
            sock,
            m: { key: { id: 'cmd-1', remoteJid: senderJid, fromMe: true } },
            jid: senderJid,
            prefix: '.',
            jidNormalizedUser: j => String(j || '').replace(/:\d+@/, '@'),
            reply: async text => { sent.push({ to: senderJid, content: { text } }); },
            getOwnerJid: () => ownerJid,
            loadBaileys: async () => ({
                isLidUser: j => String(j || '').endsWith('@lid'),
                downloadContentFromMessage: async () => {
                    if (failDownload) throw new Error('CDN 500');
                    return Readable.from([Buffer.from('img-bytes')]);
                }
            }),
            cachedQuote: () => null,
            mentionJidFor: async (_s, _j, raw) => raw || senderJid,
            fb: s => s,
            DIV: '-'
        };

        // Placeholder resend recovery + original caption preserved
        await vvCommand({
            ...common,
            context: {
                stanzaId: 'quoted-vo-1',
                participant: senderJid,
                quotedMessage: { imageMessage: { viewOnce: true, mediaKey: Buffer.alloc(0) } }
            }
        });
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].to, ownerJid);
        assert.ok(sent[0].content.image?.url);
        assert.match(sent[0].content.caption, /original caption/);

        // Thumbnail fallback on CDN error
        failDownload = true;
        await vvCommand({
            ...common,
            context: {
                stanzaId: 'quoted-vo-2',
                participant: senderJid,
                quotedMessage: {
                    imageMessage: {
                        viewOnce: true,
                        directPath: '/v/t62/broken',
                        mediaKey: Buffer.alloc(32, 6),
                        jpegThumbnail: Buffer.from('thumb-bytes'),
                        caption: 'thumb cap'
                    }
                }
            }
        });
        assert.strictEqual(sent.length, 2);
        assert.ok(Buffer.isBuffer(sent[1].content.image));
        assert.match(sent[1].content.caption, /preview/i);
        assert.match(sent[1].content.caption, /thumb cap/);
    });

    // 2. lib/media.js SSRF protection and download timeout abort
    await test('lib/media sanitizeMediaSource rejects SSRF URLs and enforces CDN host allowlist', async () => {
        const { sanitizeMediaSource, downloadMediaToFile } = require('../lib/media');
        assert.throws(() => sanitizeMediaSource({ url: 'http://169.254.169.254/latest/meta-data/' }), /untrusted media source/i);
        assert.throws(() => sanitizeMediaSource({ url: 'https://evil.example.com/payload' }), /untrusted media source/i);
        assert.throws(() => sanitizeMediaSource({ directPath: '@evil.example.com/payload' }), /untrusted media source/i);
        const okUrl = sanitizeMediaSource({ url: 'https://mmg.whatsapp.net/o1/v/t62/abc' });
        assert.strictEqual(okUrl.url, 'https://mmg.whatsapp.net/o1/v/t62/abc');
        const okPath = sanitizeMediaSource({ directPath: '/o1/v/t62/abc' });
        assert.strictEqual(okPath.directPath, '/o1/v/t62/abc');

        // Timeout abort on hung stream
        const hungBaileys = {
            downloadContentFromMessage: async () => new Readable({ read() {} })
        };
        await assert.rejects(
            downloadMediaToFile({}, hungBaileys, {
                media: { directPath: '/o1/v/t62/hang', mediaKey: Buffer.alloc(32, 1) },
                protoKey: 'imageMessage',
                timeoutMs: 60
            }),
            /timed out|abort/i
        );
    });

    // 3. lib/store.js BigInt and circular reference safety
    await test('RecoveryCache survives BigInt and circular references during save()', () => {
        const { RecoveryCache } = require('../lib/store');
        const file = path.join(temp, 'recovery-cycle.json');
        const cache = new RecoveryCache({ file, log: () => {} });
        const cyclic = { a: 1n };
        cyclic.self = cyclic;
        cache.putMessage('m1', { conversation: 'hello', extra: cyclic }, { id: 'm1', remoteJid: '1@s.whatsapp.net' });
        cache.save();
        const reloaded = new RecoveryCache({ file, log: () => {} });
        reloaded.load();
        assert.strictEqual(reloaded.getMessage('m1')?.message?.conversation, 'hello');
        cache.close();
        reloaded.close();
    });

    // 4. lib/backoff.js Retry-After cap
    await test('backoff caps extreme Retry-After headers at 1 hour', () => {
        const { retryAfterMs, rateLimitDelay, MAX_RETRY_AFTER_MS } = require('../lib/backoff');
        assert.strictEqual(MAX_RETRY_AFTER_MS, 3600000);
        assert.strictEqual(retryAfterMs('999999999', 0), 3600000);
        assert.strictEqual(rateLimitDelay(1, '999999999', () => 0, 0), 3600000);
    });

    // 5. lib/groqAI.js fallback on ECONNABORTED, finish_reason length, and imageAI intent
    await test('GroqAI falls back on timeout, keeps length-truncated text, and bypasses intent for images', async () => {
        const axios = require('axios');
        const prevKey = process.env.GROQ_API_KEY;
        const origPost = axios.post;
        process.env.GROQ_API_KEY = 'gsk_test_key_1234567890';
        let calls = 0;
        axios.post = async () => {
            calls++;
            if (calls === 1) {
                const err = new Error('timeout');
                err.code = 'ECONNABORTED';
                throw err;
            }
            return { data: { choices: [{ finish_reason: 'length', message: { content: 'Partial but useful answer' } }] } };
        };
        const { createGroqAI } = require('../lib/groqAI');
        const ai = createGroqAI();
        try {
            const reply = await ai.askGroq('15550000002@s.whatsapp.net', 'Explain how photosynthesis works in brief.');
            assert.strictEqual(reply, 'Partial but useful answer');
            assert.strictEqual(calls, 2, 'must fall back to second model after ECONNABORTED');

            const imgReply = await ai.askGroq('15550000002@s.whatsapp.net', 'ok', undefined, { image: 'data:image/jpeg;base64,AAAA' });
            assert.strictEqual(imgReply, 'Partial but useful answer', 'short caption with image must bypass chatIntent filter');
            assert.strictEqual(calls, 3);
        } finally {
            ai.close();
            axios.post = origPost;
            if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
        }
    });

    // 6. lib/group-commands.js non-admin leave/rules, LID approve, .add explicit number
    await test('group-commands allows non-admin .leave confirm & .rules, ignores stray mentions on .add, and matches LID join requests', async () => {
        const runGroup = require('../lib/group-commands');
        const calls = [];
        const groupJid = '1203630001@g.us';
        const owner = '15550000001@s.whatsapp.net';
        const sock = {
            user: { id: owner },
            groupMetadata: async () => ({
                subject: 'Test Group',
                desc: 'Be nice.',
                participants: [{ id: owner, admin: null }] // bot is NOT admin
            }),
            groupLeave: async jid => { calls.push(['leave', jid]); },
            groupParticipantsUpdate: async (jid, targets, action) => { calls.push(['update', jid, targets, action]); return [{ status: '200' }]; },
            groupRequestParticipantsList: async () => [{ jid: '90009@lid' }],
            groupRequestParticipantsUpdate: async (jid, targets, action) => { calls.push(['req', jid, targets, action]); return [{ status: '200' }]; },
            signalRepository: { lidMapping: { getPNForLID: async lid => lid === '90009@lid' ? '15550000099@s.whatsapp.net' : null } }
        };
        const replies = [];
        const baseCtx = {
            sock,
            jid: groupJid,
            m: { key: { remoteJid: groupJid, fromMe: true, participant: owner }, message: {} },
            enabled: true,
            prefix: '.',
            normalize: j => String(j || '').replace(/:\d+@/, '@'),
            reply: async text => replies.push(text),
            send: async (_, content) => replies.push(content.text),
            fail: () => {}
        };

        // .rules works when bot is NOT admin
        await runGroup({ ...baseCtx, cmd: 'rules', parts: [] });
        assert.match(replies.at(-1), /Be nice\./);

        // .leave confirm works when bot is NOT admin
        await runGroup({ ...baseCtx, cmd: 'leave', parts: ['confirm'] });
        assert.deepStrictEqual(calls.at(-1), ['leave', groupJid]);

        // Now make bot admin to test .add and .approve
        sock.groupMetadata = async () => ({
            subject: 'Test Group',
            participants: [{ id: owner, admin: 'admin' }]
        });
        await runGroup({
            ...baseCtx,
            cmd: 'add',
            parts: ['15551234567'],
            m: {
                key: { remoteJid: groupJid, fromMe: true, participant: owner },
                message: { extendedTextMessage: { text: '.add 15551234567', contextInfo: { mentionedJid: ['15559999999@s.whatsapp.net'] } } }
            }
        });
        assert.deepStrictEqual(calls.at(-1), ['update', groupJid, ['15551234567@s.whatsapp.net'], 'add']);

        await runGroup({ ...baseCtx, cmd: 'approve', parts: ['15550000099'] });
        assert.deepStrictEqual(calls.at(-1), ['req', groupJid, ['90009@lid'], 'approve']);
    });

    // 7. lib/session-store.js LRU cap, _pending preservation on sweep, flush, close guard
    await test('FileSessionStore enforces LRU cap, preserves pending sessions on sweep, flushes, and rejects post-close writes', async () => {
        const { FileSessionStore } = require('../lib/session-store');
        const dir = path.join(temp, 'sess-store');
        const store = new FileSessionStore({ dir, maxCacheSize: 2, ttl: 60000 });
        try {
            const p1 = new Promise((res, rej) => store.set('session_01', { cookie: {}, a: 1 }, e => e ? rej(e) : res()));
            const p2 = new Promise((res, rej) => store.set('session_02', { cookie: {}, a: 2 }, e => e ? rej(e) : res()));
            const p3 = new Promise((res, rej) => store.set('session_03', { cookie: {}, a: 3 }, e => e ? rej(e) : res()));
            await store.flush();
            await Promise.all([p1, p2, p3]);
            assert.strictEqual(store._cache.size, 2, 'LRU cache must be bounded by maxCacheSize');
            // Add a pending entry not yet flushed to disk and run _sweep
            store.set('pending_01', { cookie: {}, ok: true });
            store._sweep();
            assert.ok(store._pending.has('pending_01'));
            const got = await new Promise((res, rej) => store.get('pending_01', (e, s) => e ? rej(e) : res(s)));
            assert.strictEqual(got?.ok, true);
            await store.flush();
        } finally {
            store.close();
        }
        await new Promise(resolve => {
            store.set('after_close_01', { cookie: {} }, err => {
                assert.ok(err && /closed/i.test(err.message));
                resolve();
            });
        });
    });

    // 8. Audit redaction & tail clamp, policy admin exemption, pairing offline state
    await test('AuditLog redacts secret fields and clamps tail, violatesPolicy exempts admins, and sessionStatus marks offline as reconnecting', async () => {
        const { AuditLog } = require('../lib/audit');
        const { violatesPolicy } = require('../lib/account-policy');
        const { sessionStatus } = require('../lib/pairing-state');

        const auditFile = path.join(temp, 'audit.log');
        const log = new AuditLog({ file: auditFile });
        log.record('test.secret', 'alice', { currentPassword: 'old', newPassword: 'new', groqApiKey: 'gsk_123', apiKey: 'k' });
        log.record('test.two', 'alice', { ok: true });
        await log.flush();
        const one = await log.tail(-5);
        assert.strictEqual(one.length, 1);
        const all = await log.tail(10);
        assert.strictEqual(all[0].details.currentPassword, '[redacted]');
        assert.strictEqual(all[0].details.newPassword, '[redacted]');
        assert.strictEqual(all[0].details.groqApiKey, '[redacted]');
        assert.strictEqual(all[0].details.apiKey, '[redacted]');

        assert.strictEqual(violatesPolicy({ isAdmin: true, suspended: true, rentalExpiresAt: 1 }), false);
        assert.strictEqual(sessionStatus({ status: 'offline', phoneNumber: '15551234567' }, { running: true }, null, null), 'reconnecting');
    });

    // 9. Live HTTP API regressions: reserved username, password change session/CSRF rotation,
    //    audit limit clamp, admin promotion clearing blockedFeatures, backup import Groq guard.
    await test('HTTP API enforces reserved usernames, session rotation on password change, audit clamp, admin unblock, and backup Groq check', async () => {
        const PORT = await freePort();
        const BASE = `http://127.0.0.1:${PORT}`;
        const sessionDir = path.join(temp, 'http-regressions');
        fs.mkdirSync(sessionDir, { recursive: true });
        const child = spawn(process.execPath, [path.join(ROOT, 'autoviewer.js')], {
            cwd: ROOT,
            env: {
                ...process.env,
                PORT: String(PORT),
                SESSION_DIR: sessionDir,
                NODE_ENV: 'development',
                COOKIE_SECURE: 'false',
                ADMIN_USERNAMES: '',
                GROQ_API_KEY: '',
                INVITE_CODE: 'REG1',
                CONFIG_ENV_FILES: path.join(sessionDir, 'missing.env')
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let childOut = '';
        let childErr = '';
        child.stdout.on('data', d => { childOut += d; });
        child.stderr.on('data', d => { childErr += d; });

        const req = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
            const r = http.request(new URL(p, BASE), { method, headers }, res => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => {
                    let json = null;
                    try { json = JSON.parse(data); } catch {}
                    resolve({ status: res.statusCode, headers: res.headers, body: data, json });
                });
            });
            r.on('error', reject);
            if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body));
            r.end();
        });
        const jar = res => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
        const csrfOf = res => {
            for (const c of (res.headers['set-cookie'] || [])) {
                const m = c.match(/^av_csrf=([^;]*)/);
                if (m) return decodeURIComponent(m[1]);
            }
            return '';
        };

        try {
            let ready = false;
            for (let i = 0; i < 100; i++) {
                try { if ((await req('GET', '/health')).status === 200) { ready = true; break; } } catch {}
                await new Promise(r => setTimeout(r, 200));
            }
            assert.ok(ready, `server must boot (out=${childOut.trim()} err=${childErr.trim()})`);

            // Get CSRF
            let r = await req('GET', '/api/csrf');
            let cookie = jar(r), csrf = csrfOf(r);

            // Reserved username rejected
            r = await req('POST', '/api/register', {
                headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
                body: { username: 'constructor', password: 'Password123' }
            });
            assert.strictEqual(r.status, 400);

            // Register admin
            r = await req('POST', '/api/register', {
                headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
                body: { username: 'adminone', password: 'Password123' }
            });
            assert.strictEqual(r.status, 201);
            const oldCookie = jar(r), oldCsrf = csrfOf(r);

            // Backup import with autoreply: true rejected when no Groq key is configured
            r = await req('POST', '/api/backup/import', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { settings: { autoreply: true } }
            });
            assert.strictEqual(r.status, 400);

            // Device identity + Anti-ViewOnce DM/Group scopes via PATCH /api/settings + backup export excludes secrets
            r = await req('PATCH', '/api/settings', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { browserMode: 'web', antiViewOnceDm: false, antiViewOnceGroups: false }
            });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.settings.browserMode, 'web');
            assert.strictEqual(r.json.settings.antiViewOnceDm, false);
            assert.strictEqual(r.json.settings.antiViewOnceGroups, false);
            r = await req('GET', '/api/backup/export', { headers: { Cookie: oldCookie } });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.settings.browserMode, 'web');
            assert.strictEqual(r.json.settings.antivvDm, false);
            assert.strictEqual(r.json.settings.antivvGroups, false);
            assert.strictEqual('password' in r.json.settings, false);
            assert.strictEqual('isAdmin' in r.json.settings, false);
            assert.strictEqual('createdAt' in r.json.settings, false);
            r = await req('POST', '/api/backup/import', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: r.json
            });
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.applied > 0);
            r = await req('PATCH', '/api/settings', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { browserMode: 'android', antiViewOnceDm: true, antiViewOnceGroups: true }
            });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.settings.browserMode, 'android');
            assert.strictEqual(r.json.settings.antiViewOnceDm, true);
            assert.strictEqual(r.json.settings.antiViewOnceGroups, true);

            // Register second user, restrict a feature, then promote to admin -> blockedFeatures cleared
            let r2 = await req('GET', '/api/csrf');
            let c2 = jar(r2), t2 = csrfOf(r2);
            r2 = await req('POST', '/api/register', {
                headers: { 'Content-Type': 'application/json', Cookie: c2, 'X-CSRF-Token': t2 },
                body: { username: 'memberone', password: 'Password123', invite: 'REG1' }
            });
            assert.strictEqual(r2.status, 201);

            r = await req('PATCH', '/api/admin/users/memberone', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { blockedFeatures: ['antivv'] }
            });
            assert.strictEqual(r.status, 200);
            r = await req('PATCH', '/api/admin/users/memberone', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { isAdmin: true }
            });
            assert.strictEqual(r.status, 200);
            const usersDb = JSON.parse(fs.readFileSync(path.join(sessionDir, 'users.json'), 'utf8'));
            assert.deepStrictEqual(usersDb.memberone.blockedFeatures, []);

            // Audit limit=-1 clamped to 1
            r = await req('GET', '/api/admin/audit?limit=-1', {
                headers: { Cookie: oldCookie }
            });
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.entries.length <= 1);

            // Password change rotates session & CSRF token
            r = await req('POST', '/api/account/password', {
                headers: { 'Content-Type': 'application/json', Cookie: oldCookie, 'X-CSRF-Token': oldCsrf },
                body: { currentPassword: 'Password123', newPassword: 'NewPassword456' }
            });
            assert.strictEqual(r.status, 200);
            const newCookie = jar(r), newCsrf = csrfOf(r);
            assert.ok(newCookie && newCookie !== oldCookie, 'password change must rotate session cookie');
            assert.ok(newCsrf && newCsrf !== oldCsrf, 'password change must rotate CSRF token');

            // Old session cookie is no longer valid
            r = await req('GET', '/api/session', { headers: { Cookie: oldCookie } });
            assert.strictEqual(r.status, 401);
            // New session cookie works
            r = await req('GET', '/api/session', { headers: { Cookie: newCookie } });
            assert.strictEqual(r.status, 200);

            // SSE auth & mismatched context guards
            r = await req('GET', '/api/events');
            assert.strictEqual(r.status, 401);
            r = await req('GET', '/api/events?context=wrong-context', { headers: { Cookie: newCookie } });
            assert.strictEqual(r.status, 401);

            // Authenticated SSE stream receives connected, session (settings), notifications, and closes on logout
            const csrfNew = await req('GET', '/api/csrf', { headers: { Cookie: newCookie } });
            const newContext = csrfNew.json.context;
            let sseBuf = '';
            let sseClosed = false;
            const sseRes = await new Promise((resolve, reject) => {
                const sseReq = http.request(new URL('/api/events?context=' + encodeURIComponent(newContext), BASE), {
                    method: 'GET',
                    headers: { Cookie: newCookie }
                }, res => {
                    res.on('data', chunk => { sseBuf += String(chunk); });
                    res.on('end', () => { sseClosed = true; });
                    resolve(res);
                });
                sseReq.on('error', reject);
                sseReq.end();
            });
            const waitForSse = async (pattern, ms = 3000) => {
                const end = Date.now() + ms;
                while (Date.now() < end) {
                    if (pattern.test(sseBuf)) return true;
                    await new Promise(res => setTimeout(res, 25));
                }
                return false;
            };
            assert.strictEqual(sseRes.statusCode, 200);
            assert.match(String(sseRes.headers['content-type'] || ''), /^text\/event-stream/);
            assert.strictEqual(sseRes.headers['x-accel-buffering'], 'no');
            assert.ok(await waitForSse(/event: connected/), 'SSE must emit connected');

            r = await req('PATCH', '/api/settings', {
                headers: { 'Content-Type': 'application/json', Cookie: newCookie, 'X-CSRF-Token': newCsrf },
                body: { antiEdit: false }
            });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.settings.antiEdit, false);
            assert.ok(await waitForSse(/event: session/), 'PATCH /api/settings must emit session SSE event');

            r = await req('POST', '/api/admin/notifications', {
                headers: { 'Content-Type': 'application/json', Cookie: newCookie, 'X-CSRF-Token': newCsrf },
                body: { title: 'Live Notice', message: 'Hello SSE', type: 'announcement', sendWhatsapp: false }
            });
            assert.strictEqual(r.status, 201);
            assert.ok(await waitForSse(/event: notifications/), 'broadcast notification must emit notifications SSE event');

            // Member account: admin restricts antiedit -> turns off & blocks re-enable with 403
            let r3 = await req('GET', '/api/csrf');
            let c3 = jar(r3), t3 = csrfOf(r3);
            r3 = await req('POST', '/api/register', {
                headers: { 'Content-Type': 'application/json', Cookie: c3, 'X-CSRF-Token': t3 },
                body: { username: 'membertwo', password: 'Password123', invite: 'REG1' }
            });
            assert.strictEqual(r3.status, 201);
            const m2Cookie = jar(r3), m2Csrf = csrfOf(r3);
            r = await req('PATCH', '/api/admin/users/membertwo', {
                headers: { 'Content-Type': 'application/json', Cookie: newCookie, 'X-CSRF-Token': newCsrf },
                body: { permissions: { antiedit: false } }
            });
            assert.strictEqual(r.status, 200);
            r = await req('PATCH', '/api/settings', {
                headers: { 'Content-Type': 'application/json', Cookie: m2Cookie, 'X-CSRF-Token': m2Csrf },
                body: { antiEdit: true }
            });
            assert.strictEqual(r.status, 403);
            r = await req('GET', '/api/session', { headers: { Cookie: m2Cookie } });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.settings.antiEdit, false);

            // Logout closes the active SSE stream cleanly
            r = await req('POST', '/api/logout', {
                headers: { 'Content-Type': 'application/json', Cookie: newCookie, 'X-CSRF-Token': newCsrf },
                body: {}
            });
            assert.strictEqual(r.status, 200);
            const endWait = Date.now() + 3000;
            while (!sseClosed && Date.now() < endWait) await new Promise(res => setTimeout(res, 25));
            assert.strictEqual(sseClosed, true, 'logout must close open SSE streams immediately');
        } finally {
            child.kill('SIGTERM');
            await new Promise(r => setTimeout(r, 300));
            try { child.kill('SIGKILL'); } catch {}
        }
    });

    // 10. WA_BROWSER_MODE=android opt-in + Chrome platform ID pairing code IQ + rollback on error
    await test('WA_BROWSER_MODE=android opts into Android identity and sends pairing code via sock.query with rollback on error', async () => {
        const prevMode = process.env.WA_BROWSER_MODE;
        const prevSess = process.env.SESSION_DIR;
        process.env.WA_BROWSER_MODE = 'android';
        process.env.SESSION_DIR = path.join(temp, 'andpair-session');
        const makeEv = () => {
            const map = new Map();
            return {
                on: (k, fn) => { if (!map.has(k)) map.set(k, []); map.get(k).push(fn); },
                off: () => {},
                emit: (k, ...args) => { for (const fn of map.get(k) || []) fn(...args); },
                removeAllListeners: () => map.clear(),
                listeners: (k) => map.get(k) || []
            };
        };
        let capturedOpts = null;
        let queryNodes = [];
        let failQuery = true;
        const sent = [];
        const ev = makeEv();
        const creds = {
            registered: false,
            me: null,
            pairingCode: undefined,
            pairingEphemeralKeyPair: { public: Buffer.alloc(32, 2) },
            noiseKey: { public: Buffer.alloc(32, 3) }
        };
        const sock = {
            ev,
            ws: { on: () => {}, removeAllListeners: () => {} },
            authState: { creds, keys: { get: async () => ({}), set: async () => {} } },
            generateMessageTag: () => 'tag-1',
            query: async (node) => {
                queryNodes.push(node);
                if (failQuery) throw Object.assign(new Error('bad-request'), { output: { statusCode: 400 } });
                return { tag: 'iq', attrs: { type: 'result' } };
            },
            requestPairingCode: async () => { throw new Error('must not use fire-and-forget requestPairingCode'); },
            end: async () => {}
        };
        const createAccount = require('../bot_worker');
        const acct = createAccount({
            userId: 'andpair1',
            phone: '233555000111',
            send: msg => sent.push(msg),
            exit: () => {},
            initialSettings: { autostatus: false, autoreply: false, mode: 'self' },
            loadLibrary: async () => ({
                makeWASocket: opts => { capturedOpts = opts; return sock; },
                useMultiFileAuthState: async () => ({ state: sock.authState, saveCreds: async () => {} }),
                DisconnectReason: { loggedOut: 401 },
                Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '1'], android: v => [v, 'Android', ''] },
                isJidNewsletter: () => false,
                isLidUser: () => false,
                isPnUser: () => true,
                jidNormalizedUser: j => j,
                proto: { WebMessageInfo: { Status: {}, StubType: {} } },
                bytesToCrockford: () => 'ABCD1234',
                derivePairingCodeKey: async () => Buffer.alloc(32, 4),
                aesEncryptCTR: buf => buf,
                jidEncode: (u, s) => `${u}@${s}`,
                S_WHATSAPP_NET: 's.whatsapp.net'
            })
        });
        try {
            await new Promise(r => setImmediate(r));
            assert.deepStrictEqual(capturedOpts?.browser, ['13', 'Android', '']);
            const onConn = ev.listeners('connection.update')[0];
            await onConn({ qr: 'fake-qr' });
            await new Promise(r => setTimeout(r, 20));
            assert.strictEqual(queryNodes.length, 1);
            const children = queryNodes[0].content[0].content;
            assert.strictEqual(children.find(c => c.tag === 'companion_platform_id')?.content, '1');
            assert.strictEqual(children.find(c => c.tag === 'companion_platform_display')?.content, 'Chrome (Mac OS)');
            assert.deepStrictEqual(children.find(c => c.tag === 'link_code_pairing_nonce')?.content, Buffer.alloc(1));
            assert.strictEqual(creds.pairingCode, undefined, 'failed query must roll back pairingCode');
            assert.strictEqual(creds.me, null, 'failed query must roll back me');
            assert.ok(sent.some(m => m.type === 'ERROR'), 'failed query must emit ERROR instead of fake code');

            failQuery = false;
            await onConn({ qr: 'fake-qr-2' });
            await new Promise(r => setTimeout(r, 20));
            assert.strictEqual(queryNodes.length, 2);
            assert.strictEqual(creds.pairingCode, 'ABCD1234');
            assert.ok(sent.some(m => m.type === 'PAIRING_CODE' && m.code === 'ABCD1234'));
        } finally {
            await acct.stop(0);
            if (prevMode === undefined) delete process.env.WA_BROWSER_MODE; else process.env.WA_BROWSER_MODE = prevMode;
            if (prevSess === undefined) delete process.env.SESSION_DIR; else process.env.SESSION_DIR = prevSess;
        }
    });

    await test('antivv DM/group/per-group scopes, .vv2/.pvv/.rvo private reveal, and emoji view-once shortcut', async () => {
        const { handleAntiViewOnce, shouldAutoRevealViewOnce } = require('../lib/worker/anti-viewonce');
        const makeHandleOwnerCommand = require('../commands');
        const ownerJid = '15550000001@s.whatsapp.net';
        const peerJid = '15550000002@s.whatsapp.net';
        const groupA = '120363000111111@g.us';
        const groupB = '120363000222222@g.us';

        // Scope matrix
        assert.strictEqual(shouldAutoRevealViewOnce(peerJid, { antivv: true, antivvDm: false }), false);
        assert.strictEqual(shouldAutoRevealViewOnce(peerJid, { antivv: true, antivvDm: true }), true);
        assert.strictEqual(shouldAutoRevealViewOnce(groupA, { antivv: true, antivvGroups: false, antivvGroupOverrides: { [groupA]: true } }), true);
        assert.strictEqual(shouldAutoRevealViewOnce(groupB, { antivv: true, antivvGroups: false, antivvGroupOverrides: { [groupA]: true } }), false);
        assert.strictEqual(shouldAutoRevealViewOnce(groupA, { antivv: true, antivvGroups: true, antivvGroupOverrides: { [groupA]: false } }), false);
        assert.strictEqual(shouldAutoRevealViewOnce(groupB, { antivv: true, antivvGroups: true, antivvGroupOverrides: { [groupA]: false } }), true);

        const avvSent = [];
        const mockAvvSock = { sendMessage: async (jid, content) => avvSent.push({ jid, content }) };
        await handleAntiViewOnce({
            sock: mockAvvSock,
            m: { key: { id: 'skip-dm', remoteJid: peerJid, fromMe: false, isViewOnce: true }, message: {} },
            jid: peerJid, rawMessage: null, state: { creds: { me: { id: ownerJid } } },
            userSettings: { antivv: true, antivvDm: false }, ownerJid,
            jidNormalizedUser: j => j, resolveAuthorJid: async () => peerJid,
            acceptAntiVV: () => true, acceptAntiVVNotice: () => true,
            loadBaileys: async () => ({}), log: { log() {}, warn() {}, error() {} }
        });
        assert.strictEqual(avvSent.length, 0, 'antivvDm:false must suppress DM auto-reveal');

        await handleAntiViewOnce({
            sock: mockAvvSock,
            m: { key: { id: 'allow-grp-a', remoteJid: groupA, participant: peerJid, fromMe: false, isViewOnce: true }, message: {} },
            jid: groupA, rawMessage: null, state: { creds: { me: { id: ownerJid } } },
            userSettings: { antivv: true, antivvGroups: false, antivvGroupOverrides: { [groupA]: true } }, ownerJid,
            jidNormalizedUser: j => j, resolveAuthorJid: async () => peerJid,
            acceptAntiVV: () => true, acceptAntiVVNotice: () => true,
            loadBaileys: async () => ({}), log: { log() {}, warn() {}, error() {} }
        });
        assert.strictEqual(avvSent.length, 1, 'per-group override true must allow auto-reveal when groups default is false');

        // .antivv subcommands, .vv vs .vv2/.pvv/.rvo, and owner single-emoji shortcut
        const userSettings = { antivv: true, antivvDm: true, antivvGroups: true, antivvGroupOverrides: {}, mode: 'public', admins: [] };
        const msgStore = new Map();
        const voKey = { id: 'vo-grp-msg', remoteJid: groupA, participant: peerJid, fromMe: false, isViewOnce: true };
        const voMsg = { imageMessage: { directPath: '/v/t62/img', mediaKey: Buffer.alloc(32, 5), caption: 'peek' } };
        msgStore.set(voKey.id, { key: voKey, message: voMsg });
        const normKey = { id: 'norm-grp-msg', remoteJid: groupA, participant: peerJid, fromMe: false };
        msgStore.set(normKey.id, { key: normKey, message: { conversation: 'plain text' } });

        const sent = [];
        const updates = [];
        const mockSock = {
            user: { id: ownerJid },
            sendMessage: async (jid, content) => sent.push({ jid, content })
        };
        const handler = makeHandleOwnerCommand({
            userSettings,
            persistSettings: async changes => { updates.push(changes); return true; },
            sendToParent: () => {},
            loadBaileys: async () => ({
                jidNormalizedUser: j => j,
                isLidUser: () => false,
                isPnUser: () => true,
                downloadContentFromMessage: async () => Readable.from([Buffer.from('image-bytes')])
            }),
            getCurrentSocket: () => mockSock,
            getStatusStore: () => new Map(),
            getMsgStore: () => msgStore,
            getOwnerJid: () => ownerJid,
            clearHistory: () => {},
            historyKey: id => id
        });

        await handler(mockSock, '.antivv dm off', { key: { id: 'c1', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antivv dm off' } }, ownerJid);
        assert.strictEqual(userSettings.antivvDm, false);
        await handler(mockSock, '.antivv groups off', { key: { id: 'c2', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antivv groups off' } }, ownerJid);
        assert.strictEqual(userSettings.antivvGroups, false);
        await handler(mockSock, '.antivv group on', { key: { id: 'c3', remoteJid: groupA, fromMe: true }, message: { conversation: '.antivv group on' } }, groupA);
        assert.deepStrictEqual(userSettings.antivvGroupOverrides, { [groupA]: true });
        await handler(mockSock, '.antivv status', { key: { id: 'c4', remoteJid: groupA, fromMe: true }, message: { conversation: '.antivv status' } }, groupA);
        assert.match(sent.at(-1).content.text, /custom/i);
        await handler(mockSock, '.antivv group reset', { key: { id: 'c5', remoteJid: groupA, fromMe: true }, message: { conversation: '.antivv group reset' } }, groupA);
        assert.deepStrictEqual(userSettings.antivvGroupOverrides, {});

        // .vv in group posts to group; .vv2/.pvv/.rvo post privately to ownerJid
        sent.length = 0;
        const quoteCtx = { stanzaId: voKey.id, participant: peerJid };
        await handler(mockSock, '.vv', { key: { id: 'v1', remoteJid: groupA, fromMe: true }, message: { extendedTextMessage: { text: '.vv', contextInfo: quoteCtx } } }, groupA);
        assert.strictEqual(sent.at(-1).jid, groupA, '.vv in group must post in group');
        for (const alias of ['.vv2', '.pvv', '.rvo']) {
            await handler(mockSock, alias, { key: { id: 'v-' + alias, remoteJid: groupA, fromMe: true }, message: { extendedTextMessage: { text: alias, contextInfo: quoteCtx } } }, groupA);
            assert.strictEqual(sent.at(-1).jid, ownerJid, `${alias} must reveal privately to ownerJid`);
        }

        // Owner single-emoji reply to view-once -> private reveal
        sent.length = 0;
        const emojiVo = await handler(mockSock, '👀', { key: { id: 'e1', remoteJid: groupA, fromMe: true }, message: { extendedTextMessage: { text: '👀', contextInfo: quoteCtx } } }, groupA);
        assert.strictEqual(emojiVo, true);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].jid, ownerJid);
        assert.match(sent[0].content.caption, /peek/);

        // Owner emoji reply to normal message -> ignored
        sent.length = 0;
        const emojiNorm = await handler(mockSock, '👀', { key: { id: 'e2', remoteJid: groupA, fromMe: true }, message: { extendedTextMessage: { text: '👀', contextInfo: { stanzaId: normKey.id, participant: peerJid } } } }, groupA);
        assert.strictEqual(emojiNorm, false);
        assert.strictEqual(sent.length, 0);

        // Non-owner emoji reply to view-once -> ignored
        const nonOwnerEmoji = await handler(mockSock, '👀', { key: { id: 'e3', remoteJid: groupA, participant: peerJid, fromMe: false }, message: { extendedTextMessage: { text: '👀', contextInfo: quoteCtx } } }, groupA);
        assert.strictEqual(nonOwnerEmoji, false);
        assert.strictEqual(sent.length, 0);

        // Admin restriction blocks .antivv and .vv2
        userSettings.blockedFeatures = ['antivv'];
        await handler(mockSock, '.antivv on', { key: { id: 'r1', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antivv on' } }, ownerJid);
        assert.match(sent.at(-1).content.text, /restricted by your administrator/);
        await handler(mockSock, '.vv2', { key: { id: 'r2', remoteJid: groupA, fromMe: true }, message: { extendedTextMessage: { text: '.vv2', contextInfo: quoteCtx } } }, groupA);
        assert.match(sent.at(-1).content.text, /restricted by your administrator/);

        // .antiedit toggle and admin restriction
        userSettings.blockedFeatures = [];
        userSettings.antiedit = true;
        await handler(mockSock, '.antiedit off', { key: { id: 'ae1', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antiedit off' } }, ownerJid);
        assert.strictEqual(userSettings.antiedit, false);
        await handler(mockSock, '.antiedit on', { key: { id: 'ae2', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antiedit on' } }, ownerJid);
        assert.strictEqual(userSettings.antiedit, true);
        userSettings.blockedFeatures = ['antiedit'];
        await handler(mockSock, '.antiedit on', { key: { id: 'ae3', remoteJid: ownerJid, fromMe: true }, message: { conversation: '.antiedit on' } }, ownerJid);
        assert.match(sent.at(-1).content.text, /restricted by your administrator/);
        assert.ok(updates.length >= 6);
    });

    fs.rmSync(temp, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
})().catch(err => {
    fs.rmSync(temp, { recursive: true, force: true });
    console.error(err);
    process.exitCode = 1;
});
