'use strict';

function createEventHub({ maxPerUser = 5, maxGlobal = 200, heartbeatMs = 25000 } = {}) {
    const clients = new Set();
    const byUser = new Map();
    let heartbeatTimer = null;

    function stopHeartbeatIfIdle() {
        if (clients.size === 0 && heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }

    function remove(client) {
        if (!clients.delete(client)) return;
        const set = byUser.get(client.username);
        if (set) {
            set.delete(client);
            if (set.size === 0) byUser.delete(client.username);
        }
        stopHeartbeatIfIdle();
    }

    function endClient(client) {
        remove(client);
        try {
            if (!client.res.writableEnded && !client.res.destroyed) client.res.end();
        } catch {}
    }

    function writeRaw(client, chunk) {
        const res = client.res;
        if (res.writableEnded || res.destroyed) {
            remove(client);
            return false;
        }
        try {
            res.write(chunk);
            return true;
        } catch {
            remove(client);
            return false;
        }
    }

    function ensureHeartbeat() {
        if (heartbeatTimer || !heartbeatMs || heartbeatMs <= 0) return;
        heartbeatTimer = setInterval(() => {
            for (const client of [...clients]) {
                writeRaw(client, ': ping\n\n');
            }
        }, heartbeatMs);
        if (heartbeatTimer.unref) heartbeatTimer.unref();
    }

    function sendEvent(client, event, payload = {}) {
        let serialized;
        try { serialized = JSON.stringify(payload ?? {}); }
        catch { serialized = '{}'; }
        const safeEvent = String(event || 'message').replace(/[^a-zA-Z0-9_-]/g, '');
        return writeRaw(client, `event: ${safeEvent}\ndata: ${serialized}\n\n`);
    }

    function subscribe(req, res, { username, sessionId, isAdmin = false }) {
        if (clients.size >= maxGlobal) return false;

        let userSet = byUser.get(username);
        if (userSet && userSet.size >= maxPerUser) {
            let oldest = null;
            for (const existing of userSet) {
                if (!oldest || existing.createdAt < oldest.createdAt) oldest = existing;
            }
            if (oldest) endClient(oldest);
            userSet = byUser.get(username);
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const client = {
            username,
            sessionId: sessionId || null,
            isAdmin: !!isAdmin,
            res,
            createdAt: Date.now()
        };

        clients.add(client);
        if (!userSet) {
            userSet = new Set();
            byUser.set(username, userSet);
        }
        userSet.add(client);
        ensureHeartbeat();

        const onClose = () => remove(client);
        req.on('close', onClose);
        res.on('close', onClose);

        writeRaw(client, 'retry: 10000\nevent: connected\ndata: {"ok":true}\n\n');
        return true;
    }

    function notifyUser(username, event, payload = {}, opts = {}) {
        const userSet = byUser.get(username);
        if (!userSet) return;
        const exclude = opts.excludeSessionId;
        for (const client of [...userSet]) {
            if (exclude && client.sessionId === exclude) continue;
            sendEvent(client, event, payload);
        }
    }

    function notifyAdmins(event, payload = {}, opts = {}) {
        const exclude = opts.excludeSessionId;
        for (const client of [...clients]) {
            if (!client.isAdmin) continue;
            if (exclude && client.sessionId === exclude) continue;
            sendEvent(client, event, payload);
        }
    }

    function notifyAll(event, payload = {}, opts = {}) {
        const exclude = opts.excludeSessionId;
        for (const client of [...clients]) {
            if (exclude && client.sessionId === exclude) continue;
            sendEvent(client, event, payload);
        }
    }

    function disconnectSession(sessionId) {
        if (!sessionId) return;
        for (const client of [...clients]) {
            if (client.sessionId === sessionId) endClient(client);
        }
    }

    function disconnectUser(username, opts = {}) {
        const userSet = byUser.get(username);
        if (!userSet) return;
        const exclude = opts.excludeSessionId;
        for (const client of [...userSet]) {
            if (exclude && client.sessionId === exclude) continue;
            endClient(client);
        }
    }

    function closeAll() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        for (const client of [...clients]) {
            endClient(client);
        }
    }

    function stats() {
        return { total: clients.size, users: byUser.size };
    }

    return {
        subscribe,
        notifyUser,
        notifyAdmins,
        notifyAll,
        disconnectSession,
        disconnectUser,
        closeAll,
        stats
    };
}

module.exports = { createEventHub };
