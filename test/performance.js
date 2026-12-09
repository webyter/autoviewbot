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
        } finally { clearInterval(keep); }
        console.log('Performance regression checks passed: 1000 DB reads -> 1 file read; 100 unchanged touches -> 0 extra writes.');
    } finally {
        store?.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
