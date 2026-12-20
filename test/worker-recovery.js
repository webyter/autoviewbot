'use strict';
const assert = require('node:assert/strict');
const { createRecovery } = require('../lib/worker-recovery');

async function run() {
    const timers = new Map(), started = [];
    let id = 0, readable = false, draining = true, busy = false, writable = true;
    const db = { alice: { running: true, createdAt: 1 }, off: {running:false},
        expired:{ running:true, rentalExpiresAt:1 } };
    const recovery = createRecovery({
        readDB() { if (!readable) throw Error('DB_UNAVAILABLE'); return db; },
        dbTransaction: async fn => { if (writable) fn(db); return writable; },
        occupied: () => busy,
        start: async (name, clear, force, phone) => {
            if (draining) throw Object.assign(Error('stopping'), {code:'WORKER_DRAINING'});
            started.push({name, phone});
            return 'started';
        },
        schedule(fn, delay) { timers.set(++id, {fn, delay}); return id; },
        cancel(key) { timers.delete(key); }, log() {}
    });
    async function tick(delay) {
        assert.equal(timers.size, 1);
        const [[key, timer]] = timers;
        assert.equal(timer.delay, delay);
        timers.delete(key);
        await timer.fn();
    }
    recovery.boot();
    readable = true;
    await tick(10000);
    await tick(0);
    assert.equal(db.alice.running, true);
    draining = false;
    await tick(3000);
    assert.deepEqual(started, [{name:'alice',phone:null}]);
    readable = false;
    recovery.queue('alice', 1, 3000, '15550000001');
    await tick(3000);
    readable = true;
    await tick(10000);
    assert.equal(started[1].phone, '15550000001');
    recovery.queue('alice', 1, 3000);
    db.alice = {createdAt:2, running:true};
    await tick(3000);
    recovery.queue('alice', 2, 3000);
    busy = true;
    await tick(3000);
    busy = false;
    recovery.queue('alice', 2, 3000);
    recovery.clear('alice');
    assert.equal(timers.size, 0);
    writable = false;
    recovery.queue('alice', 2, 0, null, true);
    await tick(0);
    writable = true;
    await tick(10000);
    assert.equal(db.alice.running, false);
    assert.equal(started.length, 2);
    recovery.queue('alice', 2, 3000);
    recovery.close();
    assert.equal(timers.size, 0);
    console.log('Worker recovery, cancellation, account replacement and storage retry checks passed');
}
run().catch(err => { console.error(err); process.exitCode = 1; });
