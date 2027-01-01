'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { violatesPolicy } = require('../account-policy');
const { rentalExpired } = require('../pairing-state');
const { stopWorker, forkWorker, restartPlan } = require('../worker-lifecycle');
const { workerSettingsPayload, isValidGroupOverrides, sanitizeGroupOverrides } = require('../worker-settings');
const { ALLOWED_PRESENCE, ALLOWED_BROWSER_MODES, isValidUsername } = require('./security');

const noopHub = { notifyUser() {}, notifyAdmins() {}, notifyAll() {}, disconnectUser() {}, disconnectSession() {}, subscribe() { return false; }, closeAll() {} };

const WORKER_EDITABLE_KEYS = [
    'autoreply', 'chatai', 'antideleteMsg', 'antidelete', 'antideleteStatus', 'antiedit',
    'antiTagStatus', 'autostatus', 'statusReact', 'groupAdmin', 'groupChatAI',
    'reactEmojis', 'antilink', 'antivv', 'antivvDm', 'antivvGroups', 'antivvGroupOverrides',
    'anticall', 'allow', 'block',
    'persona', 'admins', 'mode', 'commandPrefix', 'voiceNotes', 'voiceReplies',
    'imageAI', 'groupai', 'groupchatai', 'voicenotes', 'vn', 'prefix',
    'commandprefix', 'presence', 'ghost', 'browserMode'
];

function createWorkerManager({ appDir, SESSION_BASE, readDB, dbTransaction, isShuttingDown, eventHub = noopHub }) {
    const MAX_INSTANCES_FILE = path.join(SESSION_BASE, 'server-config.json');
    const LEGACY_MAX_INSTANCES_FILE = path.join(appDir, 'server-config.json');

    function loadMaxInstances() {
        const env = Math.min(Math.max(1, parseInt(process.env.MAX_INSTANCES || '5', 10) || 5), 50);
        for (const file of [MAX_INSTANCES_FILE, LEGACY_MAX_INSTANCES_FILE]) {
            try {
                const c = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (Number.isFinite(c.maxInstances)) return Math.min(Math.max(1, c.maxInstances | 0), 50);
            } catch {}
        }
        return env;
    }

    let MAX_INSTANCES = loadMaxInstances();
    function saveMaxInstances(n) {
        n = Math.min(Math.max(1, n | 0), 50);
        const tmp = MAX_INSTANCES_FILE + '.tmp.' + process.pid + '.' + Date.now();
        try {
            fs.writeFileSync(tmp, JSON.stringify({ maxInstances: n }), { mode: 0o600 });
            fs.renameSync(tmp, MAX_INSTANCES_FILE);
            MAX_INSTANCES = n;
            return true;
        } catch (e) {
            try { fs.unlinkSync(tmp); } catch {}
            console.warn('[Manager] saveMaxInstances failed:', e.message);
            return false;
        }
    }

    const instances = new Map();
    const lastPairingCodeCache = new Map();
    const lastActivityEmit = new Map();
    const startingLock = new Set();
    const replacingWorkers = new Set();
    const startupWatchdogs = new Map();
    const crashCounts = new Map();

    const recovery = require('../worker-recovery').createRecovery({
        readDB, dbTransaction, start: startUserBot,
        occupied: username => instances.has(username) || replacingWorkers.has(username) || startingLock.has(username)
    });
    const clearPendingRestart = recovery.clear;

    function clearStartupWatchdog(username) {
        if (startupWatchdogs.has(username)) {
            clearTimeout(startupWatchdogs.get(username));
            startupWatchdogs.delete(username);
        }
    }

    async function stopUserBot(username) {
        clearPendingRestart(username);
        clearStartupWatchdog(username);
        const inst = instances.get(username);
        if (inst) {
            inst.stopRequested = true;
            inst.status = 'stopping';
            await stopWorker(inst.child);
            const current = instances.get(username);
            if (current && current !== inst) return;
            instances.delete(username);
        }
        startingLock.delete(username);
        crashCounts.delete(username);
        lastPairingCodeCache.delete(username);
        lastActivityEmit.delete(username);
        eventHub.notifyUser(username, 'session', { reason: 'stopped' });
        eventHub.notifyAdmins('admin', { reason: 'stopped', username });
    }

    async function startUserBot(username, clearSession = false, force = false, phoneNumber = null) {
        if (!isValidUsername(username)) throw Object.assign(new Error('Invalid account name'), { status: 400 });
        if (replacingWorkers.has(username) || instances.get(username)?.stopRequested) return 'busy';
        const cooling = instances.get(username)?.retryAt;
        if (cooling && cooling > Date.now()) throw Object.assign(new Error('Connection retry is cooling down. Please wait.'), { status: 429 });
        if (isShuttingDown()) throw Object.assign(new Error('Server is shutting down'), { status: 503 });
        if (!force && startingLock.has(username)) {
            console.log(`[Manager] Bot already starting for ${username}`);
            return 'busy';
        }
        if (instances.size >= MAX_INSTANCES && !instances.has(username)) {
            console.log(`[Manager] Instance limit (${MAX_INSTANCES}) reached. Cannot start bot for ${username}.`);
            return 'capacity';
        }

        const accounts = readDB();
        if (!Object.hasOwn(accounts, username)) throw Object.assign(new Error('Unknown account'), { status: 404 });
        const account = accounts[username];
        if (account.suspended) throw Object.assign(new Error('Account suspended'), { status: 403 });
        if (rentalExpired(account)) throw Object.assign(new Error('Rental expired'), { status: 403 });

        clearPendingRestart(username);
        clearStartupWatchdog(username);
        lastPairingCodeCache.delete(username);

        if (instances.has(username)) {
            const existing = instances.get(username);
            replacingWorkers.add(username);
            try {
                existing.status = 'stopping';
                await stopWorker(existing.child);
                const current = readDB()[username];
                if (existing.stopRequested || isShuttingDown() || !current?.running || current.suspended || current.createdAt !== account.createdAt || rentalExpired(current)) return 'busy';
                if (instances.get(username) === existing) instances.delete(username);
                startingLock.delete(username);
            } finally { replacingWorkers.delete(username); }
        }
        if (isShuttingDown()) return 'busy';
        if (instances.size >= MAX_INSTANCES && !instances.has(username)) return 'capacity';

        const orphans = require('../worker-cleanup')({
            script: path.join(appDir, 'bot_worker.js'), sessionBase: SESSION_BASE, username
        });
        if (orphans.length) throw Object.assign(new Error('Previous worker is shutting down. Retry shortly.'), { status: 503, code: 'WORKER_DRAINING' });

        startingLock.add(username);
        try {
            if (clearSession) {
                lastPairingCodeCache.delete(username);
                const sessionDir = path.join(SESSION_BASE, username);
                if (fs.existsSync(sessionDir)) {
                    for (const f of fs.readdirSync(sessionDir)) {
                        fs.rmSync(path.join(sessionDir, f), { recursive: true, force: true });
                    }
                }
            }

            let onlineSince = null;
            const child = forkWorker(username, phoneNumber, undefined, workerSettingsPayload(readDB()[username]));

            child.on('message', (msg) => {
                const inst = instances.get(username);
                if (!inst || inst.child !== child || inst.stopRequested || inst.status === 'stopping') return;

                switch (msg.type) {
                    case 'STATUS':
                        inst.status = msg.status;
                        if (msg.status !== 'online') onlineSince = null;
                        if (msg.status === 'online' || msg.status === 'connecting') inst.retryAt = null;
                        if (msg.status === 'connecting' && msg.newAttempt) {
                            inst.connectionStartedAt = Date.now();
                            if (inst.phoneNumber) inst.pairingStartedAt = Date.now();
                        }
                        if (msg.status === 'offline' || (msg.status === 'connecting' && msg.newAttempt)) {
                            inst.qr = null;
                            inst.qrDataUrl = null;
                            inst.pairingCode = null;
                            lastPairingCodeCache.delete(username);
                            if (msg.status === 'connecting') inst.errorMsg = null;
                        }
                        if (msg.status === 'online') {
                            onlineSince ??= Date.now();
                            inst.phoneNumber = null;
                            inst.qr = null;
                            inst.qrDataUrl = null;
                            inst.pairingCode = null;
                            inst.errorMsg = null;
                            lastPairingCodeCache.delete(username);
                            clearStartupWatchdog(username);
                        }
                        eventHub.notifyUser(username, 'session', { reason: 'status', status: msg.status });
                        eventHub.notifyAdmins('admin', { reason: 'status', username, status: msg.status });
                        break;
                    case 'PAIRING_CODE':
                        if (!inst.phoneNumber || inst.phoneNumber !== msg.phone || !['starting', 'connecting', 'pairing', 'error'].includes(inst.status)) break;
                        inst.status = 'pairing';
                        inst.errorMsg = null;
                        inst.pairingCode = msg.code;
                        lastPairingCodeCache.set(username, { code: msg.code, phone: msg.phone, ts: Date.now(), worker: child });
                        console.log(`[Manager] Pairing code received for ${username}`);
                        eventHub.notifyUser(username, 'session', { reason: 'pairing' });
                        break;
                    case 'ACTIVITY':
                        inst.activity = require('../command-activity').snapshot(msg.data || {});
                        if (Date.now() - (lastActivityEmit.get(username) || 0) >= 1000) {
                            lastActivityEmit.set(username, Date.now());
                            eventHub.notifyUser(username, 'session', { reason: 'activity' });
                        }
                        break;
                    case 'METRICS':
                        if (Number.isFinite(msg.rss) && Number.isFinite(msg.heapUsed)) {
                            inst.metrics = { rss: msg.rss, heapUsed: msg.heapUsed, cpuPercent: msg.cpuPercent, at: Date.now() };
                        }
                        break;
                    case 'QR':
                        if (inst.phoneNumber || ['online', 'stopping', 'stopped'].includes(inst.status) || typeof msg.qr !== 'string' || !msg.qr || inst.qr === msg.qr) break;
                        inst.errorMsg = null;
                        inst.status = 'connecting';
                        inst.qr = msg.qr;
                        inst.qrDataUrl = null;
                        inst.qrRevision = crypto.randomUUID();
                        console.log(`[Manager] QR ready for ${username}`);
                        eventHub.notifyUser(username, 'session', { reason: 'qr' });
                        inst.qrRenderPromise = QRCode.toDataURL(msg.qr, { width: 560, margin: 4, errorCorrectionLevel: 'H' });
                        inst.qrRenderPromise.then(url => {
                            const current = instances.get(username);
                            if (current === inst && current.qr === msg.qr && current.status === 'connecting') {
                                current.qrDataUrl = url;
                                eventHub.notifyUser(username, 'session', { reason: 'qr-ready' });
                            }
                        }).catch(e => {
                            console.error('[Manager] QR generation error:', e.message);
                            if (instances.get(username) === inst && inst.qr === msg.qr) inst.qrRenderPromise = null;
                        });
                        break;
                    case 'PP_URL':
                        inst.ppUrl = msg.url;
                        try { fs.writeFileSync(path.join(SESSION_BASE, username, 'avatar.url'), msg.url, 'utf8'); } catch {}
                        eventHub.notifyUser(username, 'session', { reason: 'avatar' });
                        break;
                    case 'ACCOUNT_INFO':
                        inst.phone = msg.phone;
                        inst.accountName = msg.name;
                        eventHub.notifyUser(username, 'session', { reason: 'account' });
                        break;
                    case 'NOTIFICATION_DELIVERED': {
                        const notifId = msg.notificationId;
                        if (notifId) {
                            try {
                                const file = path.join(SESSION_BASE, 'notifications.json');
                                if (fs.existsSync(file)) {
                                    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
                                    if (Array.isArray(list)) {
                                        const item = list.find(n => n.id === notifId);
                                        if (item) {
                                            item.delivered_count = (item.delivered_count || 0) + 1;
                                            const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
                                            fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
                                            fs.renameSync(tmp, file);
                                        }
                                    }
                                }
                            } catch (e) {
                                console.error('[Manager] Failed to record delivered notification:', e.message);
                            }
                        }
                        break;
                    }
                    case 'LOG':
                        console.log(`[Worker:${username}] ${msg.data}`);
                        break;
                    case 'LOGGED_OUT':
                        console.log(`[Manager] ${username} reported logged out. Clearing running flag.`);
                        inst.stopRequested = true;
                        inst.status = 'stopped';
                        lastPairingCodeCache.delete(username);
                        dbTransaction((db) => {
                            if (Object.hasOwn(db, username) && db[username].createdAt === account.createdAt) db[username].running = false;
                        });
                        eventHub.notifyUser(username, 'session', { reason: 'logged-out' });
                        eventHub.notifyAdmins('admin', { reason: 'logged-out', username });
                        break;
                    case 'ERROR':
                        inst.status = 'error';
                        inst.pairingCode = null;
                        inst.qr = null;
                        inst.qrDataUrl = null;
                        lastPairingCodeCache.delete(username);
                        inst.retryAt = Number.isFinite(msg.retryAt) ? msg.retryAt : null;
                        inst.errorMsg = msg.message || `Error (code ${msg.code})`;
                        console.log(`[Manager] ${username} reported error: ${inst.errorMsg}`);
                        eventHub.notifyUser(username, 'session', { reason: 'error' });
                        eventHub.notifyAdmins('admin', { reason: 'error', username });
                        break;
                    case 'CRASH':
                        console.error(`[Manager] ${username} crashed (${msg.kind || 'code'}): ${msg.message || 'unknown'}`);
                        break;
                    case 'UPDATE_SETTINGS': {
                        const changes = msg.changes || {};
                        const KEYMAP = {
                            chatai: 'autoreply', antidelete: 'antideleteMsg', persona: 'botInstructions',
                            groupai: 'groupChatAI', groupchatai: 'groupChatAI', voicenotes: 'voiceNotes',
                            vn: 'voiceNotes', prefix: 'commandPrefix', commandprefix: 'commandPrefix', ghost: 'presence'
                        };
                        const BOOL_KEYS = new Set(['autoreply', 'antideleteMsg', 'antideleteStatus', 'antiedit', 'antiTagStatus', 'autostatus', 'statusReact', 'groupAdmin', 'groupChatAI', 'antilink', 'antivv', 'antivvDm', 'antivvGroups', 'anticall', 'voiceNotes', 'voiceReplies', 'imageAI']);
                        const LIST_KEYS = new Set(['allow', 'block', 'admins']);
                        let committedSettings;
                        dbTransaction((db) => {
                            const u = Object.hasOwn(db, username) ? db[username] : null;
                            const active = instances.get(username);
                            if (!u || u.createdAt !== account.createdAt || active?.child !== child ||
                                active.stopRequested || active.status === 'stopping') throw new Error('Worker no longer owns account');
                            if (u.suspended || rentalExpired(u)) throw new Error('Account inactive');
                            if (Object.hasOwn(changes, 'mode')) {
                                if (!['self', 'private', 'public'].includes(changes.mode)) throw new Error('Invalid command access');
                                u.modeVersion = 2;
                            }
                            for (const k of WORKER_EDITABLE_KEYS) {
                                if (!Object.hasOwn(changes, k)) continue;
                                const destKey = KEYMAP[k] || k;
                                const val = changes[k];
                                if (BOOL_KEYS.has(destKey) && typeof val !== 'boolean') throw new Error('Invalid boolean setting');
                                if (LIST_KEYS.has(destKey) && (!Array.isArray(val) || val.length > 200 || val.some(v => typeof v !== 'string' || v.length > 32))) throw new Error('Invalid list setting');
                                if (destKey === 'antivvGroupOverrides') {
                                    if (!isValidGroupOverrides(val)) throw new Error('Invalid group overrides');
                                    u[destKey] = sanitizeGroupOverrides(val);
                                    continue;
                                }
                                if (destKey === 'botInstructions' && (typeof val !== 'string' || val.length > 1000)) throw new Error('Invalid persona setting');
                                if (destKey === 'commandPrefix' && (typeof val !== 'string' || !val.length || val.length > 3)) throw new Error('Invalid prefix setting');
                                if (destKey === 'presence' && !ALLOWED_PRESENCE.has(val)) throw new Error('Invalid presence setting');
                                if (destKey === 'browserMode' && !ALLOWED_BROWSER_MODES.has(val)) throw new Error('Invalid browser mode');
                                if (destKey === 'reactEmojis' && !(typeof val === 'string' ? val.length <= 256 : (Array.isArray(val) && val.length <= 10 && val.every(v => typeof v === 'string' && v.length <= 32)))) throw new Error('Invalid emoji setting');
                                u[destKey] = val;
                            }
                            if (Object.hasOwn(changes, 'persona')) u.persona = u.botInstructions;
                            if (!u.groupAdmin) u.antilink = false;
                            u.updatedAt = Date.now();
                            if (violatesPolicy(u)) throw Error('Feature restricted by administrator');
                            committedSettings = workerSettingsPayload(u);
                        }).then(ok => {
                            if (ok) eventHub.notifyUser(username, 'session', { reason: 'settings' });
                            if (instances.get(username)?.child !== child || !child.connected) return;
                            try { child.send({ type: 'SETTINGS_ACK', requestId: msg.requestId, ok, settings: ok ? committedSettings : undefined }, () => {}); } catch {}
                        });
                        break;
                    }
                }
            });

            child.on('exit', (code, signal) => {
                console.log(`[Manager] Worker for ${username} exited (pid ${child.pid}, code ${code}, signal ${signal}). Active: ${instances.size - (instances.get(username)?.child === child ? 1 : 0)}/${MAX_INSTANCES}`);
                const isCurrent = instances.get(username)?.child === child;
                if (isCurrent) {
                    const { stopRequested } = instances.get(username);
                    lastPairingCodeCache.delete(username);
                    lastActivityEmit.delete(username);
                    startingLock.delete(username);
                    instances.delete(username);
                    clearStartupWatchdog(username);
                    eventHub.notifyUser(username, 'session', { reason: 'stopped' });
                    eventHub.notifyAdmins('admin', { reason: 'stopped', username });
                    if (!isShuttingDown() && !stopRequested && !replacingWorkers.has(username)) {
                        const plan = restartPlan(crashCounts.get(username), onlineSince === null ? 0 : Date.now() - onlineSince);
                        if (!plan) {
                            crashCounts.delete(username);
                            console.error(`[Manager] Repeated exits for ${username}. Pausing until manual restart. Session preserved.`);
                            recovery.queue(username, account.createdAt, 0, null, true);
                            return;
                        }
                        crashCounts.set(username, plan.failures);
                        console.log(`[Manager] Restarting ${username} in ${plan.delay / 1000}s`);
                        recovery.queue(username, account.createdAt, plan.delay, null);
                    }
                } else if (!instances.has(username)) {
                    startingLock.delete(username);
                    lastPairingCodeCache.delete(username);
                }
            });

            child.on('error', (err) => {
                console.error(`[Manager] Worker error for ${username}:`, err.message);
            });

            if (!child.pid) throw Object.assign(new Error('Worker could not start'), { status: 503 });

            let cachedPpUrl = null;
            try {
                const avatarFile = path.join(SESSION_BASE, username, 'avatar.url');
                if (fs.existsSync(avatarFile)) cachedPpUrl = fs.readFileSync(avatarFile, 'utf8').trim();
            } catch {}

            instances.set(username, {
                child,
                status: 'starting',
                connectionStartedAt: Date.now(),
                pairingStartedAt: phoneNumber ? Date.now() : null,
                qr: null,
                qrDataUrl: null,
                pairingCode: null,
                phoneNumber: phoneNumber || null,
                ppUrl: cachedPpUrl,
                errorMsg: null
            });

            console.log(`[Manager] Assigned worker for ${username} (pid ${child.pid}). Active: ${instances.size}/${MAX_INSTANCES}`);

            const wd = setTimeout(async () => {
                startupWatchdogs.delete(username);
                const inst = instances.get(username);
                if (inst?.child !== child || inst.status !== 'starting') return;
                console.log(`[Manager] ${username} stuck in starting state. Stopping worker.`);
                try { await stopWorker(child); }
                catch (err) { console.error('[Manager] Watchdog stop failed:', err.message); }
            }, 45000);
            startupWatchdogs.set(username, wd);
        } catch (e) {
            startingLock.delete(username);
            throw e;
        }
        return 'started';
    }

    async function startFromDashboard(username, res, force = false) {
        const row = readDB()[username];
        if (!row) { res.status(404).json({ status: 'error', message: 'Account not found.' }); return false; }
        if (row.suspended) { res.status(403).json({ error: 'Account suspended.' }); return false; }
        if (rentalExpired(row)) { res.status(403).json({ status: 'error', message: 'Rental expired.' }); return false; }
        if (replacingWorkers.has(username) || instances.get(username)?.stopRequested || (!force && startingLock.has(username))) {
            res.status(409).json({ status: 'error', message: 'Bot is already running or changing state.' });
            return false;
        }
        if (instances.size >= MAX_INSTANCES && !instances.has(username)) {
            res.status(503).json({ status: 'error', message: 'No worker slots are available.' });
            return false;
        }
        const saved = await dbTransaction(db => {
            if (!Object.hasOwn(db, username) || db[username].createdAt !== row.createdAt || db[username].suspended) throw new Error('Account changed');
            db[username].running = true;
            db[username].updatedAt = Date.now();
        });
        if (!saved) { res.status(503).json({ status: 'error', message: 'Could not save the requested start.' }); return false; }
        let started;
        try {
            started = await startUserBot(username, false, force);
        } finally {
            if (started !== 'started' && !instances.has(username) && !replacingWorkers.has(username)) {
                await dbTransaction(db => {
                    if (Object.hasOwn(db, username) && db[username].createdAt === row.createdAt && !instances.has(username)) {
                        db[username].running = false;
                    }
                });
            }
        }
        if (started !== 'started') {
            res.status(started === 'busy' ? 409 : 503).json({ status: 'error', message: 'Cannot start the bot right now.' });
            return false;
        }
        res.json({ status: 'ok' });
        return true;
    }

    function workerMemory() {
        let rss = 0, heapUsed = 0, cpuPercent = 0, reported = 0;
        for (const { metrics } of instances.values()) {
            if (!metrics || Date.now() - metrics.at > 90000) continue;
            reported++;
            rss += metrics.rss;
            heapUsed += metrics.heapUsed;
            cpuPercent += metrics.cpuPercent || 0;
        }
        return {
            rss: Math.round(rss), heapUsed: Math.round(heapUsed),
            cpuPercent: Math.round(cpuPercent * 10) / 10, reported, total: instances.size
        };
    }

    function checkMemoryWarn() {
        const totalMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
        if (totalMb > 400) {
            console.warn(`[Manager] High memory: ${totalMb}MB RSS — consider reducing MAX_INSTANCES or worker memory limit`);
        }
    }

    async function checkRentalExpirations() {
        try {
            const now = Date.now();
            const expired = Object.entries(readDB()).filter(([name, row]) =>
                rentalExpired(row, now) && (row.running || instances.has(name)));
            if (!expired.length) return;
            const saved = await dbTransaction(db => {
                for (const [name] of expired) {
                    if (!rentalExpired(db[name], now) || !db[name].running) continue;
                    db[name].running = false;
                    db[name].updatedAt = now;
                }
            });
            if (!saved) console.error('[Rental] Could not persist expired worker state.');
            const current = readDB();
            await Promise.all(expired.map(async ([name]) => {
                if (!rentalExpired(current[name], now)) return;
                await stopUserBot(name);
            }));
        } catch (err) {
            console.error('[Rental] Could not finish expiration sweep:', err.message);
        }
    }

    function stopAll() {
        recovery.close();
        startupWatchdogs.forEach(tid => clearTimeout(tid));
        startupWatchdogs.clear();
        const children = Array.from(instances.values()).map(i => i.child).filter(Boolean);
        for (const child of children) {
            try { child.kill('SIGTERM'); } catch {}
        }
        const killTimer = setTimeout(() => {
            for (const child of children) {
                try {
                    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                } catch {}
            }
        }, 8000);
        if (killTimer.unref) killTimer.unref();
        return children;
    }

    return {
        instances,
        lastPairingCodeCache,
        replacingWorkers,
        recovery,
        getMaxInstances: () => MAX_INSTANCES,
        saveMaxInstances,
        clearPendingRestart,
        startUserBot,
        stopUserBot,
        startFromDashboard,
        workerMemory,
        checkMemoryWarn,
        checkRentalExpirations,
        stopAll
    };
}

module.exports = { createWorkerManager, WORKER_EDITABLE_KEYS };
