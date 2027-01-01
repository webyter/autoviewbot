/**
 * AutoViewer — Master Manager
 * Multi-user WhatsApp automation platform orchestrating lib/server/*.
 */

// Session files hold WhatsApp credentials and users.json holds bcrypt hashes.
process.umask(0o077);

const http = require('http');
const path = require('path');
const express = require('express');
process.env.DOTENV_QUIET = 'true';
require('dotenv/config');

const config = require('./config.js');
const { acquireInstanceLock } = require('./lib/instance-lock');
const lockPath = path.join(process.env.SESSION_DIR || path.join(__dirname, 'session'), 'autoviewer.lock');
let releaseInstanceLock;
try { releaseInstanceLock = acquireInstanceLock(lockPath); }
catch (err) { console.error('[Manager]', err.message); process.exit(1); }
process.on('exit', releaseInstanceLock);

const { SESSION_BASE, loadDB, readDB, dbTransaction } = require('./lib/db');
const { getGroqStatus } = require('./lib/groqAI');
const { startKeepAlive } = require('./lib/keepalive');
const { AuditLog } = require('./lib/audit');
const { configureSecurity } = require('./lib/server/security');
const { createEventHub } = require('./lib/server/event-hub');
const { createWorkerManager } = require('./lib/server/worker-manager');
const { registerAuthRoutes } = require('./lib/server/routes-auth');
const { registerSettingsRoutes } = require('./lib/server/routes-settings');
const { registerAdminRoutes } = require('./lib/server/routes-admin');
const { registerHealthAndErrors } = require('./lib/server/routes-health');
const registerCompatApi = require('./lib/compat-api');

const app = express();
const port = process.env.PORT || 3000;
const auditLog = new AuditLog({ file: path.join(SESSION_BASE, 'audit.log') });
const eventHub = createEventHub();

let shuttingDown = false;
let keepAliveTimer = null;
let rentalTimer = null;
let keepAliveController = null;
let keepAliveState = null;
let mainServer = null;
let legacyServer = null;

const memUsage = () => ({
    rss: Math.round(process.memoryUsage().rss / 1024 / 1024),
    heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
    heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
});

const security = configureSecurity(app, { SESSION_BASE, readDB });
const manager = createWorkerManager({
    appDir: __dirname,
    SESSION_BASE,
    readDB,
    dbTransaction,
    isShuttingDown: () => shuttingDown,
    eventHub
});

registerAuthRoutes(app, {
    appDir: __dirname,
    SESSION_BASE,
    dbTransaction,
    instances: manager.instances,
    replacingWorkers: manager.replacingWorkers,
    auditLog,
    eventHub,
    ...security
});

const announcements = registerAdminRoutes(app, {
    SESSION_BASE,
    dbTransaction,
    instances: manager.instances,
    lastPairingCodeCache: manager.lastPairingCodeCache,
    getMaxInstances: manager.getMaxInstances,
    saveMaxInstances: manager.saveMaxInstances,
    startFromDashboard: manager.startFromDashboard,
    stopUserBot: manager.stopUserBot,
    workerMemory: manager.workerMemory,
    auditLog,
    eventHub,
    memUsage,
    ...security
});

const { saveUserSettings } = registerSettingsRoutes(app, {
    dbTransaction,
    instances: manager.instances,
    getMaxInstances: manager.getMaxInstances,
    startFromDashboard: manager.startFromDashboard,
    stopUserBot: manager.stopUserBot,
    auditLog,
    eventHub,
    getAnnouncement: announcements.getAnnouncement,
    ...security
});

registerCompatApi(app, {
    SESSION_BASE,
    loadDB,
    readDB,
    dbTransaction,
    instances: manager.instances,
    lastPairingCodeCache: manager.lastPairingCodeCache,
    getMaxInstances: manager.getMaxInstances,
    clearPendingRestart: manager.clearPendingRestart,
    replacingWorkers: manager.replacingWorkers,
    startUserBot: manager.startUserBot,
    stopUserBot: manager.stopUserBot,
    writeLimiter: security.writeLimiter,
    statusLimiter: security.statusLimiter,
    requireUser: security.requireUser,
    requireAdmin: security.requireAdmin,
    sessionContext: security.sessionContext,
    ah: security.ah,
    auditLog,
    eventHub,
    saveUserSettings,
    readAnnouncement: announcements.readAnnouncement,
    setAnnouncement: announcements.setAnnouncement,
    isValidUsername: security.isValidUsername,
    config
});

registerHealthAndErrors(app, {
    SESSION_BASE,
    sessionStore: security.sessionStore,
    readDB,
    instances: manager.instances,
    getMaxInstances: manager.getMaxInstances,
    currentLogin: security.currentLogin,
    checkMemoryWarn: manager.checkMemoryWarn,
    getKeepAliveState: () => keepAliveState,
    memUsage
});

process.on('unhandledRejection', (reason) => {
    console.error('[Manager] Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[Manager] Uncaught Exception:', err);
    cleanup();
    process.exit(1);
});

function cleanup() {
    shuttingDown = true;
    console.log('[Manager] Shutting down...');
    if (keepAliveController) { try { keepAliveController.stop(); } catch {} keepAliveController = null; }
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (rentalTimer) clearInterval(rentalTimer);
    try { eventHub.closeAll(); } catch {}
    if (mainServer) { try { mainServer.close(); } catch {} mainServer = null; }
    if (legacyServer) { try { legacyServer.close(); } catch {} legacyServer = null; }
    return manager.stopAll();
}

async function shutdown() {
    if (shuttingDown) return;
    const children = cleanup();
    const exited = Promise.all(children.map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', resolve);
        child.once('error', resolve);
    })));
    let deadline;
    try { await Promise.race([exited, new Promise(resolve => { deadline = setTimeout(resolve, 9000); })]); }
    finally { clearTimeout(deadline); }
    await Promise.allSettled([
        auditLog.flush(),
        typeof security.sessionStore.flush === 'function' ? security.sessionStore.flush() : Promise.resolve()
    ]);
    try { security.sessionStore.close(); } catch {}
    process.exit(0);
}
process.on('SIGINT', () => { shutdown(); });
process.on('SIGTERM', () => { shutdown(); });

mainServer = app.listen(port, () => {
    console.log(`[Manager] Multi-user dashboard running at http://localhost:${port}`);

    const legacyPort = 3001;
    if (Number(port) !== legacyPort && !process.env.SESSION_DIR) {
        try {
            const configuredBase = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
            const redirectBase = configuredBase
                ? (/^https?:\/\//i.test(configuredBase) ? configuredBase : `https://${configuredBase}`)
                : null;
            legacyServer = http.createServer((req, res) => {
                const safePath = '/' + String(req.url || '/').replace(/^\/+/, '');
                let targetBase = redirectBase;
                if (!targetBase) {
                    const hostHeader = String(req.headers.host || '').trim();
                    const hostOnly = hostHeader.startsWith('[')
                        ? (hostHeader.match(/^(\[[^\]]+\])/)?.[1] || 'localhost')
                        : (hostHeader.split(':')[0] || 'localhost');
                    const safeHost = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(hostOnly) ? hostOnly : 'localhost';
                    targetBase = `http://${safeHost}:${port}`;
                }
                res.writeHead(301, { Location: `${targetBase}${safePath}` });
                res.end();
            });
            legacyServer.on('error', () => {});
            legacyServer.listen(legacyPort, () => {
                console.log(`[Manager] Redirecting legacy port ${legacyPort} -> ${port}`);
            });
        } catch {}
    }

    if (!getGroqStatus().configured) {
        console.warn('[Manager] Groq API key is not configured. Set it in the admin panel or service environment to enable AI features.');
    }

    const keepAlive = startKeepAlive({ log: (m) => console.log(m) });
    keepAliveController = keepAlive;
    keepAliveState = keepAlive.state;
    keepAliveTimer = setInterval(() => manager.checkMemoryWarn(), 10 * 60 * 1000);

    void manager.checkRentalExpirations();
    rentalTimer = setInterval(manager.checkRentalExpirations, 60 * 1000);
    if (rentalTimer.unref) rentalTimer.unref();

    if (process.env.RENDER === 'true') {
        try {
            const { writeRenderConfig } = require('./lib/render-config');
            const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim();
            const res = writeRenderConfig({
                appDir: __dirname,
                overrides: renderUrl ? { publicUrl: renderUrl } : {}
            });
            if (res.changed) {
                console.log(`[Manager] Render blueprint refreshed: ${res.path}`);
                console.log('[Manager] NOTE: that file is ephemeral on Render Free — run `npm run render:init` locally and commit it to keep the blueprint in sync.');
            }
        } catch (e) {
            console.warn('[Manager] Could not refresh the Render blueprint:', e.message);
        }
    }

    require('./lib/worker-cleanup')({ script: path.join(__dirname, 'bot_worker.js'), sessionBase: SESSION_BASE });
    manager.recovery.boot();
});
