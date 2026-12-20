'use strict';

const counters = ['received', 'processed', 'ignored', 'failed', 'submitted', 'acknowledged', 'rejected', 'reconnects'];
function snapshot(data = {}) {
    const out = {};
    for (const key of [...counters, 'lastCommandAt', 'lastDisconnectAt', 'disconnectCode', 'nextRetryAt']) {
        out[key] = Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : 0;
    }
    return out;
}

// Per worker. Never publish message IDs, contents, recipients or command arguments.
function createActivity(publish) {
    const stats = snapshot();
    const receipts = new Map();
    let timer, closed = false;
    function changed() {
        if (closed || timer) return;
        timer = setTimeout(() => {
            timer = null;
            publish(snapshot(stats));
        }, 250);
        timer.unref();
    }
    function received() {
        stats.received++;
        stats.lastCommandAt = Date.now();
        changed();
    }
    function receiptsUpdated(updates) {
        if (!receipts.size || !Array.isArray(updates)) return;
        for (const item of updates) {
            if (!item?.key?.fromMe) continue;
            const id = item.key.id;
            const expires = receipts.get(id);
            if (!expires) continue;
            const status = item.update?.status;
            // Baileys WebMessageInfo.Status: 0 error, 1 pending, 2 server, 3–5 device/read/played.
            if (expires <= Date.now()) { receipts.delete(id); continue; }
            if (![0, 2, 3, 4, 5].includes(status)) continue;
            receipts.delete(id);
            if (status === 0) stats.rejected++;
            else stats.acknowledged++;
            changed();
        }
    }
    async function run(sock, library, execute) {
        let failed = false;
        const fail = () => { failed = true; };
        // Scope the wrapper to this invocation. Automation and notification
        // sends use the original socket and never enter the command counters.
        const tracked = Object.create(sock);
        Object.defineProperty(tracked, 'sendMessage', { value: async (to, content, options) => {
            let id;
            try {
                id = options?.messageId || library.generateMessageIDV2?.(sock.user?.id);
                if (id) {
                    if (receipts.size >= 512) receipts.delete(receipts.keys().next().value);
                    receipts.set(id, Date.now() + 3600000);
                }
                const result = await sock.sendMessage(to, content, id ? { ...options, messageId: id } : options);
                stats.submitted++;
                changed();
                return result;
            } catch (err) {
                receipts.delete(id);
                fail();
                throw err;
            }
        } });
        try {
            const accepted = await execute(tracked, fail);
            if (!failed) stats[accepted === false ? 'ignored' : 'processed']++;
        } catch (err) {
            fail();
            throw err;
        } finally {
            if (failed) stats.failed++;
            changed();
        }
    }
    return {
        received, run, receiptsUpdated, snapshot: () => snapshot(stats),
        failed() { stats.failed++; changed(); },
        retry(code, delay) {
            stats.reconnects++;
            stats.lastDisconnectAt = Date.now();
            stats.disconnectCode = Number.isSafeInteger(code) ? code : 0;
            stats.nextRetryAt = stats.lastDisconnectAt + delay;
            changed();
        },
        connected() { stats.nextRetryAt = 0; changed(); },
        close() { closed = true; clearTimeout(timer); receipts.clear(); }
    };
}
module.exports = { createActivity, snapshot };
