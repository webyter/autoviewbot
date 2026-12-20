'use strict';
const assert = require('assert');
const fs = require('fs');
const { Readable } = require('stream');
const make = require('../commands');

const owner = '15550000001@s.whatsapp.net';
const contact = '15550000002@s.whatsapp.net';
const group = '123456@g.us';
function fixture(options = {}) {
    const sent = [], updates = [], retries = [], files = [];
    const settings = { mode: 'public', admins: [], commandPrefix: '.', antivv: false };
    const original = {
        key: { id: 'original-media', remoteJid: group, participant: contact, fromMe: false },
        message: { imageMessage: { directPath: '/test-media', mediaKey: Buffer.alloc(32) } }
    };
    const status = {
        key: { id: 'original-status', remoteJid: 'status@broadcast', participant: contact, fromMe: false },
        message: { conversation: 'A status' }, messageTimestamp: Math.floor(Date.now() / 1000)
    };
    const statuses = new Map([[status.key.id, status]]);
    const sock = {
        user: { id: owner },
        sendMessage: async (jid, content) => {
            const file = content.image?.url;
            if (file) {
                assert.ok(fs.existsSync(file), 'media file must exist during upload');
                assert.strictEqual(fs.readFileSync(file, 'utf8'), 'decrypted-media');
                files.push(file);
            }
            sent.push({ jid, content });
            return {};
        },
        updateMediaMessage: async message => retries.push(message.key)
    };
    let attempts = 0;
    const handler = make({
        userSettings: settings, sendToParent: msg => updates.push(msg),
        ...(options.persistSettings ? { persistSettings: options.persistSettings } : {}),
        loadBaileys: async () => ({
            jidNormalizedUser: j => j.replace(/:\d+@/, '@'),
            isLidUser: j => !!j?.endsWith('@lid'), isPnUser: j => !!j?.endsWith('@s.whatsapp.net'),
            downloadContentFromMessage: async () => {
                if (options.expired && attempts++ === 0) {
                    const err = new Error('Media expired'); err.status = 410; throw err;
                }
                return Readable.from([Buffer.from('decrypted-media')]);
            }
        }),
        getCurrentSocket: () => sock, getProto: () => ({}),
        getStatusStore: () => statuses,
        getMsgStore: () => options.cached ? new Map([[original.key.id, original]]) : new Map(),
        getOwnerJid: () => owner, copyNForward: require('../lib/forward'),
        clearHistory() {}, historyKey: jid => jid, markStatusAsViewed: options.markStatusAsViewed || (async () => true)
    });
    const run = (body, overrides = {}) => handler(sock, body, {
        key: { id: 'command-message', remoteJid: group, fromMe: true, participant: owner, ...overrides.key },
        message: { extendedTextMessage: { text: body, contextInfo: {
            stanzaId: original.key.id, participant: contact, quotedMessage: original.message,
            ...overrides.context
        } } }
    }, group);
    return { run, settings, sock, statuses, sent, updates, retries, files, original, status };
}

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`  ok ${name}`); }
(async () => {
    await test('.save forwards the original status with its key', async () => {
        const f = fixture(); await f.run('.save', {context:{stanzaId:f.status.key.id,remoteJid:'status@broadcast'}});
        const forwarded = f.sent.find(x => x.content.forward);
        assert.strictEqual(forwarded?.jid, owner);
        assert.deepStrictEqual(forwarded.content.forward, { key: f.status.key, message: f.status.message });
    });
    await test('save only uses the latest status when sent without a quote',async () => {
        const f = fixture();
        await f.run('.save');
        assert.equal(f.sent.length,1);
        assert.match(f.sent[0].content.text,/No saved status/);
        await f.run('. save',{context:{stanzaId:undefined, quotedMessage:undefined, participant:undefined}});
        assert.ok(f.sent.some(item => item.content.forward?.key.id === f.status.key.id));
    });
    await test('clear follows the same direct and group history keys as ChatAI',async () => {
        const clear = require('../lib/commands/clear');
        const seen = [];
        const opts = {historyKey:(...args)=>args,clearHistory:key=>seen.push(key),reply:async()=>{},fb:x=>x,DIV:'-'};
        await clear({...opts,jid:contact,m:{key:{participant:owner}}});
        await clear({...opts,jid:group,m:{key:{participantAlt:contact}}});
        await clear({...opts,jid:group,m:{key:{}}});
        assert.deepEqual(seen,[[contact,undefined],[group,contact]]);
    });
    await test('AI options, help, aliases and account restrictions use the same commands', async () => {
        const f = fixture();
        await f.run('. voicereplies on');
        assert.match(f.sent.at(-1).content.text,/voicenotes on/);
        await f.run('.imageai on');
        assert.deepEqual(f.updates.map(u=>u.changes),[{voiceReplies:true},{imageAI:true}]);
        await f.run('. help . ping');
        assert.match(f.sent.at(-1).content.text,/WhatsApp connection delay/);
        f.settings.blockedFeatures = ['autostatus','antivv','groupAdmin','voiceNotes','imageAI'];
        for (const cmd of ['.menu','.help']) {
            await f.run(cmd);
            const text = f.sent.at(-1).content.text;
            assert.doesNotMatch(text,/\.(?:avv|vv|vn|voicenotes|imageai|kick|viewstatus|autostatus)`/);
            assert.match(text,/\.ping/);
        }
        await f.run('.imageai on');
        assert.match(f.sent.at(-1).content.text,/restricted/);
        assert.equal(f.updates.length,2);
    });
    await test('.poll preserves the question and choices for every supported prefix form', async () => {
        for (const [prefix, body] of [['.', '.poll Lunch plans? | Rice | Soup'], ['!', '!poll Lunch plans? | Rice | Soup'], ['##', '##poll Lunch plans? | Rice | Soup'], ['!', '.poll Lunch plans? | Rice | Soup']]) {
            const f = fixture(); f.settings.commandPrefix = prefix; await f.run(body);
            assert.deepStrictEqual(f.sent[0]?.content.poll, { name: 'Lunch plans?', values: ['Rice', 'Soup'], selectableCount: 1 });
        }
    });
    await test('.avv and .antivv cannot be changed by an unauthorized public user', async () => {
        for (const alias of ['avv', 'antivv']) {
            const f = fixture(); await f.run(`.${alias} on`, { key: { fromMe: false, participant: contact } });
            assert.strictEqual(f.settings.antivv, false);
            assert.strictEqual(f.updates.length, 0);
            assert.strictEqual(f.sent.length, 0);
        }
    });
    await test('.avv remains available to the owner and listed admins', async () => {
        for (const fromMe of [true, false]) {
            const f = fixture(); f.settings.admins = ['15550000002'];
            await f.run('.avv on', { key: { fromMe, participant: fromMe ? owner : contact } });
            assert.strictEqual(f.settings.antivv, true);
            assert.deepStrictEqual(f.updates[0].changes, { antivv: true });
        }
    });
    await test('.media retries the uncached quoted original and removes the temp file', async () => {
        const f = fixture({ expired: true }); await f.run('.media');
        assert.deepStrictEqual(f.retries[0], f.original.key);
        assert.strictEqual(f.files.length, 1);
        assert.ok(f.files.every(file => !fs.existsSync(file)));
    });
    await test('.media reconstructs own quoted status keys correctly', async () => {
        const f = fixture({ expired: true });
        await f.run('.media', { context: { remoteJid: 'status@broadcast', participant: owner } });
        assert.deepStrictEqual(f.retries[0], { remoteJid: 'status@broadcast', id: 'original-media', fromMe: true, participant: owner });
    });
    await test('.media keeps the full original key when cached', async () => {
        const f = fixture({ expired: true, cached: true }); await f.run('.media');
        assert.deepStrictEqual(f.retries[0], f.original.key);
    });
    await test('.vv reconstructs own quoted media keys for re-upload', async () => {
        const f = fixture({ expired: true });
        await f.run('.vv', { context: { remoteJid: 'status@broadcast', participant: owner } });
        assert.deepStrictEqual(f.retries[0], { remoteJid: 'status@broadcast', id: 'original-media', fromMe: true, participant: owner });
        assert.strictEqual(f.files.length, 1);
        assert.ok(f.files.every(file => !fs.existsSync(file)));
    });
    await test('quoted media cannot select a cached message belonging to another chat', async () => {
        for (const cmd of ['.vv', '.media']) {
            const f = fixture({ cached: true });
            f.original.key.remoteJid = 'unrelated@g.us';
            await f.run(cmd, { context: { quotedMessage: undefined } });
            assert.equal(f.files.length, 0);
            assert.equal(f.sent.length, 1);
            assert.ok(f.sent[0].content.text);
        }
    });
    await test('.vv reports missing linked-device payload privately', async () => {
        const f = fixture();
        await f.run('.vv', { context: { quotedMessage: {} } });
        assert.equal(f.sent.length, 1);
        assert.equal(f.sent[0].jid, owner);
        assert.match(f.sent[0].content.text, /did not deliver/);
        assert.equal(f.retries.length, 0);
        assert.equal(f.files.length, 0);
    });
    await test('.vv reports withheld media keys without requesting a resend', async () => {
        const f = fixture();
        await f.run('.vv', { context: { quotedMessage: { imageMessage: { mediaKey: Buffer.alloc(0), viewOnce: true } } } });
        assert.equal(f.sent.length, 1);
        assert.equal(f.sent[0].jid, owner);
        assert.match(f.sent[0].content.text, /did not provide the media key/);
        assert.equal(f.retries.length, 0);
        assert.equal(f.files.length, 0);
    });
    await test('phone identity does not authorize suffixes or unresolved LIDs', async () => {
        const { samePhone, participantSucceeded } = require('../lib/command-access');
        assert.equal(samePhone('0550001122', '+233550001122'), true);
        assert.equal(samePhone('15550000002', '5550000002'), false);
        assert.equal(samePhone('15550000002', '15550000002@lid'), false);
        assert.equal(participantSucceeded([{status: 200}]), true);
        assert.equal(participantSucceeded([{status: '403'}]), false);
        assert.equal(participantSucceeded(undefined), false);
        const f = fixture(); f.settings.admins = ['50000002'];
        await f.run('.avv on', { key: { fromMe: false, participant: contact } });
        assert.equal(f.settings.antivv, false);
        assert.equal(f.updates.length, 0);
        f.settings.admins = ['15550000002'];
        await f.run('.avv on', { key: { fromMe: false, participant: '15550000002@lid' } });
        assert.equal(f.updates.length, 0);
    });
    await test('auto-reply filters use exact phone identities and fail closed for unmapped contacts', async () => {
        const { canAutoReply } = require('../lib/command-access');
        assert.ok(canAutoReply('100@lid', {}));
        assert.ok(!canAutoReply('15550000002@lid', { allow: ['15550000002'] }));
        assert.ok(!canAutoReply('100@lid', { block: ['15550000002'] }));
        assert.ok(!canAutoReply(contact, { allow: ['15550000002'], block: ['15550000002'] }));
        assert.ok(canAutoReply('233550001122@s.whatsapp.net', { allow: ['0550001122'] }));
        assert.ok(!canAutoReply('550001122@s.whatsapp.net', { allow: ['233550001122'] }));
    });
    await test('group settings enforce anti-link dependencies across dot commands', async () => {
        const f = fixture();
        await f.run('.antilink on');
        assert.equal(f.updates.length, 0);
        await f.run('.groupadmin on');
        await f.run('.antilink on');
        assert.equal(f.settings.antilink, true);
        await f.run('.groupadmin off');
        assert.equal(f.settings.antilink, false);
    });
    await test('public users cannot retrieve private settings', async () => {
        const f = fixture();
        await f.run('.settings', { key: { fromMe: false, participant: contact } });
        assert.equal(f.sent.length, 0);
    });
    await test('prefix alias validates input and persists canonical setting', async () => {
        const f = fixture();
        await f.run('.commandprefix ##');
        assert.equal(f.settings.commandPrefix, '##');
        await f.run('##prefix abc');
        assert.equal(f.settings.commandPrefix, '##');
    });
    await test('admin restrictions apply to command aliases, manual actions and public mode', async () => {
        const f = fixture();
        f.settings.mode = 'self';
        f.settings.blockedFeatures = ['anticall','autostatus','publicCommands','antivv','voiceNotes'];
        for (const command of ['.anticall on','.viewstatuses','.mode public','.vv','.vn on']) {
            await f.run(command);
            assert.match(f.sent.at(-1).content.text, /restricted by your administrator/);
        }
        assert.equal(f.settings.mode,'self');
        assert.equal(f.updates.length,0);
    });
    await test('failed persistence does not change local settings or claim success', async () => {
        const f = fixture({ persistSettings: async () => false });
        await f.run('.anticall on');
        assert.equal(f.settings.anticall, undefined);
        assert.match(f.sent[0].content.text, /Could not save/);
    });
    await test('successful persistence is acknowledged before replying', async () => {
        let saved;
        const f = fixture({ persistSettings: async changes => { saved = changes; return true; } });
        await f.run('.anticall on');
        assert.deepEqual(saved, { anticall: true });
        assert.equal(f.settings.anticall, true);
        assert.equal(f.sent.length, 1);
    });
    await test('self mode and WhatsApp admin rights both apply to group operations', async () => {
        const f = fixture();
        f.settings.mode = 'self';
        f.settings.groupAdmin = true;
        const sender = {id:'123456789@lid', phoneNumber:contact, admin:'admin'};
        f.sock.groupMetadata = async () => ({ participants:[{id:owner, admin:'admin'}, sender] });
        const muted = [];
        f.sock.groupSettingUpdate = async (...args) => muted.push(args);
        const opts = {key:{fromMe:false, participant:sender.id, participantAlt:contact}};
        await f.run('.mute', opts);
        assert.equal(muted.length, 0);
        f.settings.admins = ['15550000002'];
        await f.run('.mute', opts);
        assert.equal(muted.length, 0, 'self mode is owner-only');
        f.settings.mode = 'private';
        await f.run('.mute', opts);
        assert.deepEqual(muted, [[group,'announcement']]);
        sender.admin = null;
        await f.run('.mute', opts);
        assert.equal(muted.length, 1);
        sender.admin = 'admin';
        f.settings.mode = 'public';
        f.settings.admins = [];
        await f.run('.unmute', opts);
        assert.deepEqual(muted.at(-1), [group,'not_announcement']);
    });
    await test('private settings and phone lists only reach the person requesting them', async () => {
        const f = fixture();
        await f.run('.settings');
        assert.equal(f.sent[0].jid, owner);
        f.settings.admins = ['15550000002'];
        const opts = {key:{fromMe:false, participant:contact}};
        await f.run('.allow list', opts);
        assert.equal(f.sent[1].jid, contact);
        await f.run('.admin list', opts);
        await f.run('.prefix !', opts);
        assert.equal(f.sent.length, 2);
        assert.equal(f.updates.length, 0);
    });
    await test('help and usage show the exact custom prefix including replacement characters', async () => {
        const f = fixture();
        f.settings.commandPrefix = '$&';
        await f.run('.help');
        for (const name of ['kick','promote','demote']) assert.ok(f.sent[0].content.text.includes('$&' + name));
        await f.run('$&roll 1d6 extra');
        assert.equal(f.sent.length,1);
        await f.run('$&help roll');
        assert.ok(f.sent[1].content.text.includes('$&roll 2d20'));
        await f.run('.prefix ! extra');
        assert.equal(f.updates.length, 0);
        await f.run('$&help', {key:{fromMe:false, participant:contact}});
        assert.ok(f.sent.at(-1).content.text.includes('$&ping'));
        assert.ok(!f.sent.at(-1).content.text.includes('$&admin'));
    });
    await test('ping and alive measure a WhatsApp reply without raw WebSocket probes', async () => {
        for (const cmd of ['.ping', '.alive']) {
            const f = fixture();
            let probe, raw = false;
            f.sock.ws = { socket: { ping() { raw = true; } } };
            f.sock.query = async (node, timeout) => {
                probe = { node, timeout };
                return { tag: 'iq', attrs: { type: 'result' } };
            };
            await f.run(cmd);
            assert.equal(raw, false);
            assert.equal(probe.node.attrs.xmlns, 'w:p');
            assert.equal(probe.node.content[0].tag, 'ping');
            assert.equal(probe.timeout, 2000);
            assert.match(f.sent[0].content.text, /Socket\s+`\d+ ms`/);
        }
    });
    await test('a failed or missing latency result still permits a reply', async () => {
        for (const query of [async () => undefined, async () => { throw Error('timeout'); }]) {
            const f = fixture();
            f.sock.query = query;
            await f.run('.ping');
            assert.equal(f.sent.length, 1);
            assert.match(f.sent[0].content.text, /Socket\s+`—`/);
        }
    });
    await test('a stalled latency probe releases the chat and replies once', async () => {
        const f = fixture();
        f.sock.query = () => new Promise(() => {});
        await f.run('.ping');
        assert.equal(f.sent.length, 1);
        assert.match(f.sent[0].content.text, /Socket\s+`—`/);
    });
    await test('viewstatus only counts successful receipts for active incoming posts', async () => {
        const attempted = [];
        const f = fixture({markStatusAsViewed: async (_, post) => {
            attempted.push(post.key.id);
            return post.key.id !== 'failed';
        }});
        for (const id of ['own', 'expired', 'failed', 'other', 'invalid']) {
            const post = {...f.status, key:{...f.status.key, id}};
            if (id === 'own') post.key.fromMe = true;
            if (id === 'expired') post.ts = Date.now() - 86400000;
            if (id === 'other') post.key.remoteJid = group;
            if (id === 'invalid') post.message = {protocolMessage:{}};
            f.statuses.set(id,post);
        }
        await f.run('.viewstatus');
        assert.deepEqual(attempted, [f.status.key.id, 'failed']);
        assert.match(f.sent[0].content.text, /sent for \*1\*/);
    });
    await test('save never substitutes a different post for a missing or expired status', async () => {
        const f = fixture();
        await f.run('.save', {context:{remoteJid:'status@broadcast', stanzaId:'missing'}});
        f.status.ts = Date.now() - 86400000;
        await f.run('.save', {context:{stanzaId:f.status.key.id}});
        assert.equal(f.sent.length, 2);
        for (const msg of f.sent) assert.match(msg.content.text, /No saved status/);
    });
    await test('duplicate list entries and malformed numbers do not update settings', async () => {
        const f = fixture();
        await f.run('.allow add +1 555 000 0002');
        await f.run('.allow add 15550000002');
        await f.run('.admin add 15550000002@invalid@s.whatsapp.net');
        assert.deepEqual(f.settings.allow, ['15550000002']);
        assert.equal(f.updates.length, 1);
    });
    await test('settings exceptions are reported without applying the change', async () => {
        const f = fixture({persistSettings: async () => { throw new Error('test failure'); }});
        await f.run('.anticall on');
        assert.equal(f.settings.anticall, undefined);
        assert.match(f.sent[0].content.text, /Could not save/);
    });
    await test('settings that depend on another feature explain how to activate it', async () => {
        const f = fixture();
        f.settings.autostatus = false;
        f.settings.autoreply = false;
        f.settings.commandPrefix = '##';
        await f.run('.statusreact on');
        assert.match(f.sent[0].content.text, /##autostatus on/);
        await f.run('##vn on');
        assert.match(f.sent[1].content.text, /##chatai on/);
        assert.equal(f.settings.autoreply, false);
        assert.equal(f.settings.autostatus, false);
    });
    await test('ambiguous setting changes leave settings untouched', async () => {
        const f = fixture();
        for (const cmd of ['.mode self public', '.anticall on off', '.presence off online', '.statusreact on off', '.ghost on off', '.vn on off']) {
            await f.run(cmd);
        }
        assert.equal(f.updates.length, 0);
        assert.equal(f.sent.length, 0);
    });
    await test('invalid dice, polls and emoji settings stay silent', async () => {
        for (const cmd of ['.poll Test | A || B', '.roll 0d6', '.roll 2d0', '.poll Test | A | a', '.emojis hello']) {
            const f = fixture();
            await f.run(cmd);
            assert.equal(f.sent.length, 0);
            assert.equal(f.updates.length, 0);
        }
    });
    await test('invalid commands never reply, change settings or perform group operations', async () => {
        const f = fixture();
        f.settings.groupAdmin = true;
        f.settings.admins = ['15550000002'];
        f.settings.commandPrefix = '##';
        let lookups = 0;
        f.sock.groupMetadata = async () => { lookups++; };
        for (const fromMe of [true,false]) {
            for (const cmd of ['.unknown', '. typo', '.ping!', '##invalid', '## ping extra', '.help nope',
                '.admin erase 15550000002', '.allow add abc', '.block what', '.reset extra',
                '.kick nope', '.mute all', '.leave yes', '.prefix abc', '.pick one', '.8ball', '.poll', '.vv', '.media']) {
                await f.run(cmd, {key:{fromMe, participant:fromMe ? owner : contact},
                    context:{stanzaId:undefined, quotedMessage:undefined, participant:undefined}});
            }
        }
        assert.equal(lookups,0);
        assert.equal(f.sent.length,0);
        assert.equal(f.updates.length,0);
    });
    console.log(`\n${passed} passed, 0 failed`);
})().catch(err => { console.error(err); process.exitCode = 1; });
