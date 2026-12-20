'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-performance-'));
process.env.SESSION_DIR = temp;
process.env.ADMIN_USERNAMES = '';
const db = require('../lib/db');
const { FileSessionStore } = require('../lib/session-store');
const call = (store, method, ...args) => new Promise((resolve, reject) =>
    store[method](...args, (err, value) => err ? reject(err) : resolve(value)));
(async () => {
    let store;
    try {
        const { RecoveryCache } = require('../lib/store');
        const options = { file: path.join(temp, 'recovery.json'), maxMessageBytes: 4096, maxStatusBytes: 2048 };
        const cache = new RecoveryCache(options);
        const image = { imageMessage: { mediaKey: Buffer.alloc(32, 7), jpegThumbnail: Buffer.alloc(1024) } };
        for (let i = 0; i < 100; i++) {
            cache.putMessage('m' + i, image, { id: 'm' + i });
            cache.putStatus('s' + i, image, { id: 's' + i }, { toNumber: () => Math.floor(Date.now()/1000) - 60 });
        }
        assert.ok(cache.stats().messageBytes <= options.maxMessageBytes);
        assert.ok(cache.stats().statusBytes <= options.maxStatusBytes);
        assert.ok(!cache.hasMessage('m0') && cache.hasMessage('m99'));
        assert.ok(!cache.hasStatus('s0') && cache.hasStatus('s99'));
        const before = cache.stats().messageBytes;
        cache.putMessage('m99', image, { id: 'm99' });
        assert.equal(cache.stats().messageBytes, before);
        cache.putMessage('oversize', { conversation: 'a'.repeat(5000) });
        assert.equal(cache.hasMessage('oversize'), false);
        assert.equal(cache.stats().messageBytes, before);
        cache.getMessage('m99').message.imageMessage.mediaKey.fill(0);
        assert.deepEqual(cache.getMessage('m99').message, image);
        cache.flush();
        assert.equal(JSON.parse(fs.readFileSync(options.file, 'utf8')).v, 1);
        const restored = new RecoveryCache(options);
        assert.ok(restored.load());
        assert.deepEqual(restored.getMessage('m99').message, image);
        assert.deepEqual([...restored.statusEntries()], [...cache.statusEntries()]);
        assert.ok(restored.getStatus('s99').ts <= Date.now() - 60000);
        restored.clear();
        assert.equal(restored.stats().messageBytes + restored.stats().statusBytes, 0);
        restored.flush();

        await db.saveDB({ alice: { isAdmin: true, allow: ['one'] } });
        const committed = fs.readFileSync(db.DB_PATH, 'utf8');
        assert.equal(await db.dbTransaction(data => { data.alice.running = 'false'; }), false);
        assert.equal(fs.readFileSync(db.DB_PATH, 'utf8'), committed);
        await assert.rejects(db.saveDB({alice: null}), /Invalid account record/);
        assert.equal(await db.dbTransaction(data => { data.alice.running = false; }), true);
        assert.equal(db.readDB().alice.running, false);
        await db.saveDB({ alice: { isAdmin: true, allow: ['one'] } });
        const originalRead = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = function(file, ...args) {
            if (file === db.DB_PATH) reads++;
            return originalRead.call(this, file, ...args);
        };
        try {
            for (let i = 0; i < 1000; i++) assert.equal(db.readDB().alice.isAdmin, true);
            assert.equal(reads, 1, 'unchanged database should be parsed once');
            const detached = db.loadDB();
            detached.alice.allow.push('two');
            assert.deepEqual(db.readDB().alice.allow, ['one']);
            assert.ok(Object.isFrozen(db.readDB().alice.allow));
            fs.writeFileSync(db.DB_PATH + '.external', JSON.stringify({ alice: { isAdmin: false } }));
            fs.renameSync(db.DB_PATH + '.external', db.DB_PATH);
            assert.equal(db.readDB().alice.isAdmin, false);
            assert.equal(reads, 2);
            for (const row of [null, [], 'invalid', { running: 'false' }, { isAdmin: 'false' }, { rentalExpiresAt: 'bad' }]) {
                fs.writeFileSync(db.DB_PATH, JSON.stringify({ alice: row }));
                assert.throws(() => db.readDB(), /DB_UNAVAILABLE/);
            }
            fs.writeFileSync(db.DB_PATH, '{broken');
            assert.throws(() => db.readDB(), /DB_UNAVAILABLE/);
        } finally { fs.readFileSync = originalRead; }
        store = new FileSessionStore({ dir: path.join(temp, 'sessions'), ttl: 86400000 });
        const sid = 'performance-session';
        let writes = 0;
        const originalWrite = store._write.bind(store);
        store._write = (...args) => { writes++; return originalWrite(...args); };
        const now = Date.now(), cookie = { expires: new Date(now + 86400000).toISOString() };
        // Keep process alive because the store uses unref'ed debounce timers.
        const keep = setInterval(() => {}, 1000);
        try {
            await call(store, 'set', sid, { user: { username: 'alice' }, cookie });
            for (let i = 0; i < 100; i++) await call(store, 'touch', sid, { cookie });
            assert.equal(writes, 1, 'unchanged session touches should not rewrite disk');
            const laterCookie = { expires: new Date(now + 86400000 + 65000).toISOString() };
            await call(store, 'touch', sid, { cookie: laterCookie });
            assert.equal(writes, 2, 'expiry should persist once throttle interval passes');
            assert.equal((await call(store, 'get', sid)).user.username, 'alice');
            await call(store, 'destroy', sid);
            await call(store, 'touch', sid, { cookie: laterCookie });
            assert.equal(await call(store, 'get', sid), null, 'touch must not recreate revoked sessions');
            assert.equal(writes, 2);
            const raceId = 'session-race-test';
            const mutable = { user: { username: 'alice' }, cookie };
            const first = call(store, 'set', raceId, mutable);
            mutable.user.username = 'tampered';
            const detached = await call(store, 'get', raceId);
            assert.equal(detached.user.username, 'alice');
            detached.user.username = 'changed';
            assert.equal((await call(store, 'get', raceId)).user.username, 'alice');
            await first;
            const saved = JSON.parse(fs.readFileSync(path.join(temp, 'sessions', raceId + '.json'), 'utf8'));
            assert.equal(saved.sess.user.username, 'alice');

            // A failed persistence attempt must discard only its own cached value.
            store._write = (_id, _data, done) => done(new Error('simulated disk failure'));
            await assert.rejects(call(store, 'set', raceId, { user: { username: 'other' }, cookie }), /disk failure/);
            assert.equal((await call(store, 'get', raceId)).user.username, 'alice');
            await assert.rejects(call(store, 'set', sid, mutable), /disk failure/);
            assert.equal(await call(store, 'get', sid), null);
            const invalidFile = path.join(store.dir, sid + '.json');
            fs.writeFileSync(invalidFile, JSON.stringify({ sess: mutable }));
            assert.equal(await call(store, 'get', sid), null);
            assert.equal(store.read(sid), null);
            fs.unlinkSync(invalidFile);
            store._write = originalWrite;
            const pending = call(store, 'set', sid, mutable);
            assert.ok(store.ids().includes(sid));
            assert.equal(store.read(sid).user.username, 'tampered');
            await call(store, 'destroy', sid);
            await pending;
            assert.equal(await call(store, 'get', sid), null);
        } finally { clearInterval(keep); }
        console.log('Performance regression checks passed: 1000 DB reads -> 1 file read; 100 unchanged touches -> 0 extra writes.');
    } finally {
        store?.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
