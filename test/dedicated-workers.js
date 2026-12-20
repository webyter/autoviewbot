'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { forkWorker, stopWorker, requestLogout } = require('../lib/worker-lifecycle');

// Exercise the actual fork, IPC transport and account lifecycle without a network connection.
if (process.send) {
    const userId = process.argv[2];
    const readFile = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
        if (file === path.join(process.env.SESSION_DIR, 'users.json')) process.exit(90);
        return readFile.call(this, file, ...args);
    };
    let attempts = 0;
    const id = ({alice:'15550000001',retry:'15550000002',bob:'15550000003'})[userId] + '@s.whatsapp.net';
    require('../bot_worker').runWorker(async () => ({
        generateMessageIDV2: () => 'outbound-id',
        proto: { WebMessageInfo: { Status: { ERROR: 0, SERVER_ACK: 2, DELIVERY_ACK: 3, READ: 4, PLAYED: 5 } } },
        Browsers: { ubuntu: () => [] }, DisconnectReason: { loggedOut: 401 },
        useMultiFileAuthState: async dir => {
            assert.equal(path.basename(dir), userId);
            if (userId === 'broken') throw new Error('test startup failure');
            return { state: { creds: {
                registered: false, me: { id }, account:{details:Buffer.alloc(10), accountSignature:Buffer.alloc(64)},
                noiseKey:{private:Buffer.alloc(32)}, signedIdentityKey:{private:Buffer.alloc(32)}
            } }, saveCreds: async () => {} };
        },
        makeWASocket({ auth }) {
            const ev = new EventEmitter();
            setImmediate(() => {
                if (userId === 'retry' && !attempts++) {
                    ev.emit('connection.update', {connection:'close'});
                } else ev.emit('connection.update', {connection:'open'});
            });
            return {
                ev, ws: new EventEmitter(), authState: auth, user: auth.creds.me,
                logout: async () => { if (userId === 'bob') throw Error('offline'); },
                end: async () => {}, sendPresenceUpdate: async () => {},
                sendMessage: async (to, { text }, { messageId }) => {
                    assert.equal(to, id);
                    assert.equal(text, userId);
                    const receipt = (status, fromMe = true) => ev.emit('messages.update', [
                        { key: { id: messageId, fromMe }, update: { status } }
                    ]);
                    receipt(2);
                    receipt(3, false);
                    setImmediate(() => {
                        process.send({ type: 'BEFORE_DELIVERY' });
                        receipt(3);
                        receipt(4);
                        process.send({ type: 'AFTER_DELIVERY' });
                    });
                }
            };
        }
    }));
} else {
    run().catch(err => { console.error(err); process.exitCode = 1; });
}

function waitFor(handle, type) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(handle.pid + ' timed out waiting for ' + type)), 8000);
        const listener = msg => {
            if (msg.type !== type) return;
            clearTimeout(timeout);
            handle.off('message', listener);
            resolve(msg);
        };
        handle.on('message', listener);
    });
}

async function checkChatIsolation() {
    const { createGroqAI } = require('../lib/groqAI');
    const axios = require('axios');
    const a = createGroqAI(), b = createGroqAI();
    const oldPost = axios.post;
    const history = [];
    process.env.GROQ_API_KEY = 'offline-test-key';
    axios.post = async (_, {messages}) => {
        history.push(messages.slice(1).map(m => m.content));
        return { data: { choices: [{message: {content:'answer'}}] } };
    };
    try {
        await a.askGroq('same-chat', 'first', 'Tester');
        await b.askGroq('same-chat', 'second', 'Tester');
        b.clearHistory('same-chat');
        await a.askGroq('same-chat', 'third', 'Tester');
        assert.deepEqual(history, [['first'], ['second'], ['first','answer','third']]);
    } finally {
        axios.post = oldPost;
        a.close();
        b.close();
    }
}

async function run() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-dedicated-'));
    process.env.SESSION_DIR = dir;
    fs.writeFileSync(path.join(dir, 'users.json'), '{}');
    delete process.env.AV_NO_AUTOSTART;
    const children = [];
    function start(name) {
        const child = forkWorker(name, null, __filename, { autostatus: false });
        children.push(child);
        return child;
    }
    try {
        const alice = start('alice'), retry = start('retry'), bob = start('bob');
        const accounts = [alice, retry, bob];
        assert.equal(new Set(accounts.map(child => child.pid)).size, 3);
        const metrics = Promise.all(accounts.map(child => waitFor(child, 'METRICS')));
        const info = await Promise.all(accounts.map(child => waitFor(child, 'ACCOUNT_INFO')));
        assert.deepEqual(info.map(m => m.phone), ['15550000001', '15550000002', '15550000003']);
        assert.ok((await metrics).every(m => m.rss > 0));
        await stopWorker(alice);
        assert.equal(alice.connected, false);
        assert.equal((await once(start('broken'), 'exit'))[0], 1);
        const exit = once(retry, 'exit');
        retry.kill('SIGKILL');
        assert.equal((await exit)[1], 'SIGKILL');
        const events = [];
        bob.on('message', msg => {
            if (msg.type.includes('DELIVER')) events.push(msg.type);
        });
        const after = waitFor(bob, 'AFTER_DELIVERY');
        const response = waitFor(bob, 'NOTIFICATION_DELIVERED');
        bob.send({type:'SEND_NOTIFICATION', notificationId:'check', text:'bob'});
        assert.equal((await response).notificationId, 'check');
        await after;
        assert.deepEqual(events, ['BEFORE_DELIVERY', 'NOTIFICATION_DELIVERED', 'AFTER_DELIVERY']);
        const replacement = start('retry');
        assert.notEqual(replacement.pid, bob.pid);
        await waitFor(replacement, 'ACCOUNT_INFO');
        assert.equal(await requestLogout(replacement), true);
        assert.equal(await requestLogout(alice), false);
        assert.equal(await requestLogout(bob), false);
        await checkChatIsolation();
        console.log('Dedicated worker isolation, reconnect, failure and shutdown checks passed');
    } finally {
        await Promise.all(children.map(child => stopWorker(child)));
        fs.rmSync(dir, {recursive:true,force:true});
    }
}
