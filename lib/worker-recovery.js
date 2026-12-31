'use strict';

const { rentalExpired } = require('./pairing-state');

// Boot and crash recovery share one cancellable timer per account. Retain
// only its identity, never an old DB snapshot or the worker's credentials.
function createRecovery({ readDB, dbTransaction, occupied, start, log = console.warn,
    schedule = setTimeout, cancel = clearTimeout, maxDrainRetries = 20 }) {
    const pending = new Map();
    let closed = false, bootTimer;
    function clear(username) {
        if (pending.has(username)) cancel(pending.get(username));
        pending.delete(username);
    }
    function queue(username, createdAt, delay, phone = null, pause = false, drainAttempts = 0) {
        if (closed) return;
        clear(username);
        const timer = schedule(async () => {
            if (closed || pending.get(username) !== timer) return;
            pending.delete(username);
            if (occupied(username)) return;
            const current = row => row?.running === true && row.createdAt === createdAt;
            try {
                const row = readDB()[username];
                if (!current(row) || row.suspended || rentalExpired(row)) return;
                if (!pause) {
                    const result = await start(username, false, false, phone);
                    if (result !== 'capacity') return;
                    log('No worker slot available. Marking account stopped.', username);
                }
            } catch (err) {
                if (closed || occupied(username) || pending.has(username)) return;
                if (err.message === 'DB_UNAVAILABLE') {
                    log('Worker recovery deferred.', username, err.message);
                    return queue(username, createdAt, 10000, phone, pause, drainAttempts);
                }
                if (err.code === 'WORKER_DRAINING' && drainAttempts < maxDrainRetries) {
                    log('Worker recovery deferred.', username, err.code);
                    return queue(username, createdAt, 3000, phone, pause, drainAttempts + 1);
                }
                log('Automatic worker start failed.', username, err.message);
            }
            // Never clear a replacement account or a newer manual start.
            const saved = await dbTransaction(db => {
                if (!closed && !occupied(username) && !pending.has(username) && current(db[username])) {
                    db[username].running = false;
                }
            });
            if (!saved && !closed && !occupied(username) && !pending.has(username)) {
                queue(username, createdAt, 10000, null, true);
            }
        }, delay);
        pending.set(username, timer);
    }
    function boot() {
        if (closed) return;
        let db;
        try { db = readDB(); }
        catch {
            log('Account storage unavailable. Retrying worker startup in 10 seconds.');
            bootTimer = schedule(boot, 10000);
            return;
        }
        let delay = 0;
        for (const [username, row] of Object.entries(db)) {
            if (!row.running || row.suspended || rentalExpired(row) || occupied(username) || pending.has(username)) continue;
            queue(username, row.createdAt, delay);
            delay += 5000;
        }
    }
    function close() {
        closed = true;
        if (bootTimer !== undefined) cancel(bootTimer);
        for (const username of pending.keys()) clear(username);
    }
    return { boot, queue, clear, close };
}

module.exports = { createRecovery };
