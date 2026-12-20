'use strict';
// Exercise real worker startup, command parsing and queues with an offline socket.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { forkWorker, stopWorker } = require('../lib/worker-lifecycle');

if (process.send) {
    const id = '15550000000@s.whatsapp.net';
    require('../bot_worker').runWorker(async () => ({
        ...await import('baileys'),
        useMultiFileAuthState: async () => ({
            state: { creds: { registered: true, me: { id } } }, saveCreds: async () => {}
        }),
        makeWASocket({ auth }) {
            const ev = new EventEmitter();
            let replies = 0;
            setImmediate(() => ev.emit('connection.update', { connection: 'open' }));
            process.on('message', async msg => {
                if (msg.type !== 'BENCH') return;
                const m = { key: { remoteJid: id, fromMe: true, id: 'command' + msg.n },
                    messageTimestamp: Math.floor(Date.now()/1000), message: { conversation: '.ping' } };
                await ev.listeners('messages.upsert')[0]({ type: 'notify', messages: [m] });
                if (replies !== msg.n) throw new Error('Missing or duplicate ping response');
                const { rss, heapUsed } = process.memoryUsage();
                process.send({ type: 'SAMPLE', rss, heapUsed, peak: process.resourceUsage().maxRSS * 1024 });
            });
            return { ev, ws: new EventEmitter(), user: { id }, authState: auth,
                end: async () => {}, sendPresenceUpdate: async () => {},
                query: async () => ({ attrs: { type: 'result' } }),
                sendMessage: async (to, body) => {
                    if (to !== id || !body.text?.includes('Socket')) throw new Error('Unexpected reply');
                    replies++;
                }
            };
        }
    }));
} else {
    run().catch(err => { console.error(err); process.exitCode = 1; });
}

function receive(child, type) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => fail(new Error('Timed out waiting for ' + type)), 30000);
        function cleanup() {
            clearTimeout(timeout);
            child.off('message', accept);
            child.off('exit', exited);
            child.off('error', fail);
        }
        function fail(err) { cleanup(); reject(err); }
        function exited() { fail(new Error('Worker exited before ' + type)); }
        function accept(msg) {
            if (msg.type !== type || (type === 'STATUS' && msg.status !== 'online')) return;
            cleanup();
            resolve(msg);
        }
        child.on('message', accept);
        child.once('exit', exited);
        child.once('error', fail);
    });
}

async function run() {
    const [workers = 4, seconds = 15, rows = 5000] = process.argv.slice(2).map(Number);
    if (![workers, seconds, rows].every(n => Number.isSafeInteger(n) && n > 0) ||
        workers > 32 || rows > 100000 || rows < workers) throw new Error('Expected workers (1–32), seconds and accounts (workers–100000)');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-benchmark-'));
    const children = [];
    let stopping = false;
    for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => { stopping = true; });
    try {
        process.env.SESSION_DIR = dir;
        process.env.CONFIG_ENV_FILES = path.join(dir, 'none');
        delete process.env.AV_NO_AUTOSTART;
        process.env.GROQ_API_KEY = '';
        const settings = { autostatus: false, botInstructions: 'x'.repeat(300) };
        const accounts = Object.fromEntries(Array.from({ length: rows }, (_, i) =>
            ['test' + i, { ...settings, password: 'x'.repeat(60), running: i < workers }]));
        fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify(accounts));
        const start = Date.now();
        for (let i = 0; i < workers; i++) children.push(forkWorker('test' + i, null, __filename, settings));
        await Promise.all(children.map(child => receive(child, 'STATUS')));
        const ready = Date.now();
        console.log({ workers, rows, startupMs: ready - start });
        let n = 0, last = 0;
        do {
            n++;
            const samples = await Promise.all(children.map(child => {
                const sample = receive(child, 'SAMPLE');
                child.send({ type: 'BENCH', n });
                return sample;
            }));
            const mean = key => +(samples.reduce((sum, s) => sum + s[key], 0) / workers / 1048576).toFixed(2);
            const elapsed = Date.now() - ready;
            if (n === 1 || elapsed - last >= 60000 || elapsed >= seconds * 1000 || stopping) {
                console.log({ elapsedMs: elapsed, replies: n * workers, meanRssMiB: mean('rss'),
                    meanPeakRssMiB: mean('peak'), meanHeapMiB: mean('heapUsed') });
                last = elapsed;
            }
            if (elapsed >= seconds * 1000 || stopping) break;
            await sleep(250);
        } while (true);
    } finally {
        await Promise.all(children.map(child => stopWorker(child)));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
