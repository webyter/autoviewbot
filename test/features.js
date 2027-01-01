'use strict';

// Regression tests for the feature modules added in this round:
//   lib/store.js      durable recovery cache
//   lib/backup.js     settings import

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RecoveryCache } = require('../lib/store');
const backup = require('../lib/backup');

let passed = 0;
let failed = 0;
async function t(name, fn) {
    try { await fn(); console.log(`  ok ${name}`); passed++; }
    catch (e) { console.error(`  FAIL ${name}: ${e.message}`); failed++; }
}

(async () => {
    console.log('\nfeature modules (store / backup)');

    await t('recovery cache persists messages across instances', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-store-'));
        const file = path.join(dir, 'recovery.json');
        const c1 = new RecoveryCache({ file });
        c1.putMessage('m1', { imageMessage: { mediaKey: Buffer.alloc(32) } }, { id: 'm1', remoteJid: '1@s.whatsapp.net' });
        c1.putStatus('s1', { imageMessage: { mediaKey: Buffer.alloc(32) } }, { id: 's1' });
        c1.save();

        const c2 = new RecoveryCache({ file });
        assert.ok(c2.load(), 'cache must load');
        assert.ok(c2.getMessage('m1'), 'message must survive a restart');
        assert.ok(c2.getStatus('s1'), 'status must survive a restart');
        assert.strictEqual(c2.getMessage('m1').message.imageMessage.mediaKey.length, 32);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await t('recovery cache is bounded and TTL-evicts', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-store-'));
        const c = new RecoveryCache({ file: path.join(dir, 'r.json'), maxMessages: 3, ttlMs: 50 });
        for (let i = 0; i < 10; i++) c.putMessage('m' + i, { conversation: 'x' }, { id: 'm' + i });
        assert.strictEqual(c.messages.size, 3, 'must not exceed maxMessages');
        await new Promise(r => setTimeout(r, 80));
        assert.strictEqual(c.getMessage('m9'), null, 'expired entries must not be returned');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await t('recovery cache survives a corrupt file', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-store-'));
        const file = path.join(dir, 'bad.json');
        fs.writeFileSync(file, '{not json');
        const c = new RecoveryCache({ file });
        assert.strictEqual(c.load(), false, 'must fail closed, not throw');
        c.putMessage('m1', { conversation: 'hi' }, { id: 'm1' });
        assert.ok(c.getMessage('m1'));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await t('backup import applies settings but never secrets', () => {
        const db = { moi: { botInstructions: 'old', allow: [], password: 'HASH' } };
        const res = backup.importUser(db, 'moi', {
            settings: { botInstructions: 'new', allow: ['233'], password: 'EVIL', isAdmin: true }
        });
        assert.strictEqual(db.moi.botInstructions, 'new');
        assert.deepStrictEqual(db.moi.allow, ['233']);
        assert.strictEqual(db.moi.password, 'HASH', 'password must not be overwritten');
        assert.strictEqual(db.moi.isAdmin, undefined, 'admin flag must not be importable');
        assert.ok(res.applied >= 2);
    });

    await t('recovery cache retains keyed media over stripped updates and upgrades stubs', async () => {
        const { mediaPayloadScore, shouldRetainExisting } = require('../lib/store');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-score-'));
        const c = new RecoveryCache({ file: path.join(dir, 'r.json') });
        const keyed = { viewOnceMessageV2: { message: { imageMessage: { mediaKey: Buffer.alloc(32, 1), directPath: '/v/t62/ok' } } } };
        const stripped = { viewOnceMessageV2: { message: { imageMessage: { mediaKey: Buffer.alloc(0) } } } };
        const thumbOnly = { imageMessage: { jpegThumbnail: Buffer.from('thumb') } };
        assert.ok(mediaPayloadScore(keyed) > mediaPayloadScore(thumbOnly));
        assert.ok(mediaPayloadScore(thumbOnly) > mediaPayloadScore(stripped));
        assert.strictEqual(shouldRetainExisting(keyed, stripped), true);
        assert.strictEqual(shouldRetainExisting(keyed, {}), true);
        assert.strictEqual(shouldRetainExisting(stripped, keyed), false);

        // Keyed entry must survive stripped and empty overwrites
        c.putMessage('vo1', keyed, { id: 'vo1', remoteJid: '1@s.whatsapp.net' });
        c.putMessage('vo1', stripped, { id: 'vo1', remoteJid: '1@s.whatsapp.net' });
        c.putMessage('vo1', {}, { id: 'vo1', remoteJid: '1@s.whatsapp.net' });
        assert.strictEqual(c.getMessage('vo1').message.viewOnceMessageV2.message.imageMessage.mediaKey.length, 32);

        // Stripped stub must upgrade once a keyed copy arrives
        c.putMessage('vo2', stripped, { id: 'vo2', remoteJid: '1@s.whatsapp.net' });
        assert.strictEqual(c.getMessage('vo2').message.viewOnceMessageV2.message.imageMessage.mediaKey.length, 0);
        c.putMessage('vo2', keyed, { id: 'vo2', remoteJid: '1@s.whatsapp.net' });
        assert.strictEqual(c.getMessage('vo2').message.viewOnceMessageV2.message.imageMessage.mediaKey.length, 32);
        c.close({ discard: true });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await t('backup export/import preserves antivv scopes and rejects invalid group overrides', () => {
        const db = {
            alice: {
                antivv: true, antivvDm: false, antivvGroups: false,
                antivvGroupOverrides: { '120363000123456@g.us': true },
                password: 'HASH'
            },
            bob: {}
        };
        const exported = backup.exportUser(db, 'alice');
        assert.strictEqual(exported.settings.antivvDm, false);
        assert.strictEqual(exported.settings.antivvGroups, false);
        assert.deepStrictEqual(exported.settings.antivvGroupOverrides, { '120363000123456@g.us': true });
        assert.strictEqual('password' in exported.settings, false);

        backup.importUser(db, 'bob', exported);
        assert.strictEqual(db.bob.antivvDm, false);
        assert.strictEqual(db.bob.antivvGroups, false);
        assert.deepStrictEqual(db.bob.antivvGroupOverrides, { '120363000123456@g.us': true });
        assert.notStrictEqual(db.bob.antivvGroupOverrides, exported.settings.antivvGroupOverrides);

        assert.throws(() => backup.importUser(db, 'bob', {
            settings: { antivvGroupOverrides: { 'not-a-group': true } }
        }), /Invalid setting: antivvGroupOverrides/);
        assert.throws(() => backup.importUser(db, 'bob', {
            settings: { antivvGroupOverrides: { '120363000123456@g.us': 'yes' } }
        }), /Invalid setting: antivvGroupOverrides/);
    });

    await t('commands engine handles .anticall and .emojis', async () => {
        const makeHandleOwnerCommand = require('../commands');
        const userSettings = {
            anticall: false,
            statusReact: true,
            reactEmojis: ['❤️', '💚'],
            admins: ['15550000002']
        };
        const parentMessages = [];
        const handler = makeHandleOwnerCommand({
            userSettings,
            sendToParent: (msg) => parentMessages.push(msg),
            loadBaileys: async () => ({
                jidNormalizedUser: (j) => j,
                isLidUser: () => false,
                isPnUser: () => true
            }),
            getCurrentSocket: () => ({ ws: { ping: (cb) => cb(null) } }),
            getProto: () => ({}),
            getStatusStore: () => new Map(),
            getMsgStore: () => new Map(),
            getOwnerJid: () => '15550000001@s.whatsapp.net',
            clearHistory: () => {},
            historyKey: () => 'k',
            markStatusAsViewed: async () => {},
            copyNForward: async () => {}
        });

        const replies = [];
        const mockSock = {
            sendMessage: async (jid, content) => { replies.push({ jid, content }); }
        };
        const ownerMsg = {
            key: { fromMe: true, remoteJid: '15550000001@s.whatsapp.net' },
            message: { conversation: '.anticall on' }
        };

        // Test .anticall on
        await handler(mockSock, '.anticall on', ownerMsg, '15550000001@s.whatsapp.net');
        assert.strictEqual(userSettings.anticall, true);
        assert.strictEqual(parentMessages[0].type, 'UPDATE_SETTINGS');
        assert.strictEqual(parentMessages[0].changes.anticall, true);

        // Test .emojis
        await handler(mockSock, '.emojis 🔥 👏 💙', ownerMsg, '15550000001@s.whatsapp.net');
        assert.deepStrictEqual(userSettings.reactEmojis, ['🔥', '👏', '💙']);

        // Test .statusreact emojis
        await handler(mockSock, '.statusreact emojis 🌟 ✨', ownerMsg, '15550000001@s.whatsapp.net');
        assert.deepStrictEqual(userSettings.reactEmojis, ['🌟', '✨']);

        // Test .settings includes anticall and emojis
        replies.length = 0;
        await handler(mockSock, '.settings', ownerMsg, '15550000001@s.whatsapp.net');
        assert.ok(replies.length > 0, 'settings should reply');
        const settingsText = replies[0].content.text;
        assert.ok(settingsText.includes('Anti-call'), 'settings must contain Anti-call');
        assert.ok(settingsText.includes('React emojis'), 'settings must contain React emojis');
        assert.ok(settingsText.includes('Anti-Edit'), 'settings must contain Anti-Edit');
    });

    await t('anti-edit handles messages.update, chained edits, upsert dedup, caption merge, and skips', async () => {
        const { extractEditPayload, handleAntiEdit } = require('../lib/worker/anti-edit');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-edit-'));
        const cache = new RecoveryCache({ file: path.join(dir, 'r.json') });
        const msgStore = { get: id => cache.getMessage(id), has: id => !!cache.getMessage(id) };
        const ownerJid = '15550000001@s.whatsapp.net';
        const peerJid = '15550000002@s.whatsapp.net';
        const groupJid = '120363000111222@g.us';
        const sent = [];
        const sock = { sendMessage: async (jid, content, opts) => sent.push({ jid, content, opts }) };
        const editedAlerts = new Set();
        const userSettings = { antiedit: true };
        const baseArgs = {
            sock, state: { creds: { me: { id: ownerJid } } }, userSettings, ownerJid,
            jidNormalizedUser: j => j, msgStore, recoveryCache: cache, editedAlerts,
            resolveAuthorJid: async (_s, k) => k.participant || k.remoteJid,
            log: { log() {}, error() {} }
        };

        // Original text edit via messages.update
        cache.putMessage('e1', { conversation: 'hello world' }, { id: 'e1', remoteJid: peerJid, fromMe: false });
        const edit1 = extractEditPayload({
            key: { id: 'e1', remoteJid: peerJid, fromMe: false },
            update: { message: { editedMessage: { message: { conversation: 'hello edited 1' } } } }
        });
        assert.ok(edit1);
        assert.strictEqual(await handleAntiEdit({ ...baseArgs, edit: edit1 }), true);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].jid, ownerJid);
        assert.match(sent[0].content.text, /hello world/);
        assert.match(sent[0].content.text, /hello edited 1/);
        assert.match(sent[0].content.text, /DM/);

        // Dedup across messages.upsert (protocolMessage type 14) with same edited text
        const dupUpsert = extractEditPayload({
            key: { id: 'proto1', remoteJid: peerJid, fromMe: false },
            rawMessage: {
                editedMessage: {
                    message: {
                        protocolMessage: {
                            type: 14,
                            key: { id: 'e1', remoteJid: peerJid, fromMe: false },
                            editedMessage: { conversation: 'hello edited 1' }
                        }
                    }
                }
            }
        });
        assert.ok(dupUpsert);
        assert.strictEqual(await handleAntiEdit({ ...baseArgs, edit: dupUpsert }), false);
        assert.strictEqual(sent.length, 1, 'duplicate edit across upsert+update must only alert once');

        // Chained edit: Edit 1 -> Edit 2
        const edit2 = extractEditPayload({
            key: { id: 'e1', remoteJid: peerJid, fromMe: false },
            update: { message: { editedMessage: { message: { extendedTextMessage: { text: 'hello edited 2' } } } } }
        });
        assert.strictEqual(await handleAntiEdit({ ...baseArgs, edit: edit2 }), true);
        assert.strictEqual(sent.length, 2);
        assert.match(sent[1].content.text, /hello edited 1/);
        assert.match(sent[1].content.text, /hello edited 2/);

        // Caption edit preserves cached mediaKey & directPath
        cache.putMessage('img1', {
            imageMessage: { mediaKey: Buffer.alloc(32, 7), directPath: '/v/t62/orig', mimetype: 'image/jpeg', caption: 'old cap' }
        }, { id: 'img1', remoteJid: groupJid, participant: peerJid, fromMe: false });
        const capEdit = extractEditPayload({
            key: { id: 'img1', remoteJid: groupJid, participant: peerJid, fromMe: false },
            update: { message: { editedMessage: { message: { imageMessage: { caption: 'new cap' } } } } }
        });
        assert.strictEqual(await handleAntiEdit({ ...baseArgs, edit: capEdit }), true);
        const updatedImg = cache.getMessage('img1').message.imageMessage;
        assert.strictEqual(updatedImg.caption, 'new cap');
        assert.strictEqual(updatedImg.directPath, '/v/t62/orig');
        assert.strictEqual(updatedImg.mediaKey.length, 32);
        assert.match(sent[2].content.text, /Group/);
        assert.match(sent[2].content.text, /old cap/);
        assert.match(sent[2].content.text, /new cap/);

        // Skips: disabled, fromMe, uncached, identical text
        cache.putMessage('e2', { conversation: 'same' }, { id: 'e2', remoteJid: peerJid, fromMe: false });
        assert.strictEqual(await handleAntiEdit({
            ...baseArgs,
            edit: extractEditPayload({ key: { id: 'e2', remoteJid: peerJid }, update: { message: { editedMessage: { message: { conversation: 'same' } } } } })
        }), false);
        assert.strictEqual(await handleAntiEdit({
            ...baseArgs,
            edit: extractEditPayload({ key: { id: 'missing', remoteJid: peerJid }, update: { message: { editedMessage: { message: { conversation: 'x' } } } } })
        }), false);
        cache.putMessage('mine', { conversation: 'a' }, { id: 'mine', remoteJid: peerJid, fromMe: true });
        assert.strictEqual(await handleAntiEdit({
            ...baseArgs,
            edit: extractEditPayload({ key: { id: 'mine', remoteJid: peerJid, fromMe: true }, update: { message: { editedMessage: { message: { conversation: 'b' } } } } })
        }), false);
        userSettings.antiedit = false;
        cache.putMessage('off1', { conversation: 'a' }, { id: 'off1', remoteJid: peerJid, fromMe: false });
        assert.strictEqual(await handleAntiEdit({
            ...baseArgs,
            edit: extractEditPayload({ key: { id: 'off1', remoteJid: peerJid }, update: { message: { editedMessage: { message: { conversation: 'b' } } } } })
        }), false);
        assert.strictEqual(sent.length, 3);

        cache.close({ discard: true });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await t('backup export/import preserves antiedit', () => {
        const db = { alice: { antiedit: false }, bob: {} };
        const exported = backup.exportUser(db, 'alice');
        assert.strictEqual(exported.settings.antiedit, false);
        backup.importUser(db, 'bob', exported);
        assert.strictEqual(db.bob.antiedit, false);
    });

    await t('event hub enforces limits, delivers scoped events, excludes sessions, and closes cleanly', () => {
        const { EventEmitter } = require('node:events');
        const { createEventHub } = require('../lib/server/event-hub');
        const makePair = () => {
            const req = new EventEmitter();
            const res = new EventEmitter();
            res.headers = {};
            res.chunks = [];
            res.writableEnded = false;
            res.destroyed = false;
            res.status = code => { res.statusCode = code; return res; };
            res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
            res.flushHeaders = () => {};
            res.write = chunk => { res.chunks.push(String(chunk)); return true; };
            res.end = () => { res.writableEnded = true; res.emit('close'); };
            return { req, res };
        };

        const hub = createEventHub({ maxPerUser: 2, maxGlobal: 3, heartbeatMs: 0 });
        const a1 = makePair(), a2 = makePair(), a3 = makePair(), b1 = makePair(), c1 = makePair();
        assert.strictEqual(hub.subscribe(a1.req, a1.res, { username: 'alice', sessionId: 's1', isAdmin: false }), true);
        assert.strictEqual(a1.res.headers['content-type'], 'text/event-stream; charset=utf-8');
        assert.strictEqual(a1.res.headers['x-accel-buffering'], 'no');
        assert.match(a1.res.chunks[0], /event: connected/);

        assert.strictEqual(hub.subscribe(a2.req, a2.res, { username: 'alice', sessionId: 's2', isAdmin: false }), true);
        // Third client for alice evicts oldest (a1)
        assert.strictEqual(hub.subscribe(a3.req, a3.res, { username: 'alice', sessionId: 's3', isAdmin: false }), true);
        assert.strictEqual(a1.res.writableEnded, true);
        assert.strictEqual(hub.stats().total, 2);

        // Global cap check (maxGlobal = 3)
        assert.strictEqual(hub.subscribe(b1.req, b1.res, { username: 'bob', sessionId: 'sb', isAdmin: true }), true);
        assert.strictEqual(hub.stats().total, 3);
        assert.strictEqual(hub.subscribe(c1.req, c1.res, { username: 'carol', sessionId: 'sc', isAdmin: false }), false);

        hub.notifyUser('alice', 'session', { reason: 'settings' }, { excludeSessionId: 's2' });
        assert.strictEqual(a2.res.chunks.some(c => c.includes('event: session')), false);
        assert.strictEqual(a3.res.chunks.some(c => c.includes('event: session')), true);

        hub.notifyAdmins('admin', { reason: 'status' });
        assert.strictEqual(b1.res.chunks.some(c => c.includes('event: admin')), true);
        assert.strictEqual(a3.res.chunks.some(c => c.includes('event: admin')), false);

        hub.notifyAll('notifications', { reason: 'announcement' });
        assert.strictEqual(a2.res.chunks.some(c => c.includes('event: notifications')), true);
        assert.strictEqual(b1.res.chunks.some(c => c.includes('event: notifications')), true);

        hub.disconnectSession('s2');
        assert.strictEqual(a2.res.writableEnded, true);
        hub.disconnectUser('alice');
        assert.strictEqual(a3.res.writableEnded, true);
        hub.closeAll();
        assert.strictEqual(b1.res.writableEnded, true);
        assert.strictEqual(hub.stats().total, 0);
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
})();
