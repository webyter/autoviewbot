'use strict';

const fs = require('fs');
const { getGroqStatus } = require('../groqAI');

function registerHealthAndErrors(app, { SESSION_BASE, sessionStore, readDB, instances, getMaxInstances, currentLogin, checkMemoryWarn, getKeepAliveState, memUsage }) {
    app.get('/livez', (req, res) => {
        res.json({ status: 'ok', uptime: process.uptime() });
    });

    app.get('/readyz', (req, res) => {
        const checks = {};
        let ok = true;
        try {
            readDB();
            checks.db = 'ok';
        } catch {
            checks.db = 'unavailable';
            ok = false;
        }
        try {
            fs.accessSync(SESSION_BASE, fs.constants.W_OK | fs.constants.X_OK);
            fs.accessSync(sessionStore.dir, fs.constants.W_OK | fs.constants.X_OK);
            checks.sessionDir = 'ok';
        } catch {
            checks.sessionDir = 'unavailable';
            ok = false;
        }
        checks.workers = instances.size;
        res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable', checks });
    });

    app.get('/health', (req, res) => {
        checkMemoryWarn();
        let authed = req.session?.user;
        if (authed) {
            try { if (!currentLogin(authed, readDB())) authed = null; }
            catch { authed = null; }
        }
        const keepAliveState = getKeepAliveState();
        res.json({
            status: 'ok',
            uptime: process.uptime(),
            activeBots: instances.size,
            maxBots: getMaxInstances(),
            memory: memUsage(),
            groq: { configured: getGroqStatus().configured },
            keepAlive: keepAliveState ? {
                enabled: keepAliveState.enabled,
                platform: keepAliveState.platform,
                intervalMin: keepAliveState.intervalMin,
                pings: keepAliveState.pings,
                failures: keepAliveState.failures,
                lastPingAt: keepAliveState.lastPingAt,
                lastStatus: keepAliveState.lastStatus,
                lastPingFailed: !!keepAliveState.lastError
            } : { enabled: false },
            bots: authed ? Array.from(instances.entries()).filter(([name]) => name === authed.username).map(([name, inst]) => ({
                username: name,
                status: inst.status,
                pid: inst.child?.pid
            })) : undefined
        });
    });

    app.use((req, res) => {
        if (req.path.startsWith('/api')) {
            return res.status(404).json({ status: 'error', message: 'Endpoint not found.' });
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
            return res.redirect('/');
        }
        res.status(404).send('Not found');
    });

    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        console.error('[Manager] Express Error:', err.type || err.code || err.name);
        if (err.message === 'DB_UNAVAILABLE') return res.status(503).json({ status: 'error', message: 'Service temporarily unavailable.' });
        const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        res.status(status).json({
            status: 'error',
            message: ({
                403: 'Access denied.',
                404: 'Account not found.',
                413: 'Request too large.',
                429: 'Please wait before retrying.',
                503: 'Service temporarily unavailable. Try again.'
            })[status] || (status >= 500 ? 'Internal server error.' : 'Bad request.')
        });
    });
}

module.exports = { registerHealthAndErrors };
