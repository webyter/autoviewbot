/**
 * AutoViewer — Master Manager
 * Production-ready multi-user WhatsApp automation platform.
 */

// Session files hold WhatsApp credentials and users.json holds bcrypt hashes —
// anything this process creates must stay private to the service user.
process.umask(0o077);

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { violatesPolicy, expiryReminder } = require('./lib/account-policy');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
process.env.DOTENV_QUIET = 'true';
require('dotenv/config');
const config = require('./config.js');
const { trustProxy, secureCookiesEnabled, isRenderWeb } = require('./lib/proxy-config');
const { acquireInstanceLock } = require('./lib/instance-lock');
const { stopWorker, forkWorker, restartPlan } = require('./lib/worker-lifecycle');
const lockPath = path.join(process.env.SESSION_DIR || path.join(__dirname, 'session'), 'autoviewer.lock');
let releaseInstanceLock;
try { releaseInstanceLock = acquireInstanceLock(lockPath); }
catch (err) { console.error('[Manager]', err.message); process.exit(1); }
process.on('exit', releaseInstanceLock);
const { SESSION_BASE, loadDB, readDB, saveDB, dbTransaction, runExclusive, inviteRequired, adminUsernameList } = require('./lib/db');
const { loadInvites, saveInvites, findLiveInvite, hasActiveInvites, inviteStatus, inviteTransaction } = require('./lib/invites');
const { testGroq, getGroqStatus } = require('./lib/groqAI');
const { parseEmojis } = require('./lib/command-parser');
const { sessionStatus, freshPairing, freshQr, rentalExpired } = require('./lib/pairing-state');
const { startKeepAlive } = require('./lib/keepalive');
const { AuditLog } = require('./lib/audit');
const backup = require('./lib/backup');


let shuttingDown = false;
const replacingWorkers = new Set();

// Official WhatsApp glyph (Simple Icons path) — used for the QR overlay and
// the favicon. The previous hand-drawn path rendered as a distorted blob.
const WHATSAPP_ICON_PATH = 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z';

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    // All page scripts and styles are served as same-origin assets.
    res.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "img-src 'self' data: blob: https://*.whatsapp.net https://*.fbcdn.net https://pps.whatsapp.net",
        "style-src 'self'",
        "script-src 'self'",
        "connect-src 'self'",
        "font-src 'self' data:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'"
    ].join('; '));
    // HSTS only makes sense (and only works) over TLS.
    if (secureCookiesEnabled()) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});
// Directly-exposed VPS deployments must not trust X-Forwarded-For (a client
// could spoof it to dodge the per-IP rate limits). PaaS/reverse-proxy setups
// keep the previous behavior unless TRUST_PROXY=0 is set.
app.set('trust proxy', trustProxy());
if (isRenderWeb() && (!trustProxy() || !secureCookiesEnabled())) {
    console.warn('[Manager] Render web service: set TRUST_PROXY=1 and COOKIE_SECURE=true in the Render Environment dashboard.');
}
const loginLimiter = rateLimit({ windowMs: 15*60*1000, max: 20, message: 'Too many login attempts, try later', standardHeaders: true, legacyHeaders: false });
const registerLimiter = rateLimit({ windowMs: 60*60*1000, max: 10, message: 'Too many registrations, try later', standardHeaders: true, legacyHeaders: false });
// The dashboard and the admin panel poll status every 4s (15/min per open tab),
// so the 60/min limiter silently 429'd real users with a couple of tabs open
// (or two users behind one NAT) and froze the dashboard. Polling gets its own,
// higher ceiling.
const statusLimiter = rateLimit({ windowMs: 60*1000, max: 300, standardHeaders: true, legacyHeaders: false });
// Write endpoints mutate state (settings, invites, bot lifecycle). They are
// session-authenticated, but a runaway client or a hijacked session could
// still hammer them — cap the write rate per IP.
const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: 'error', message: 'Too many changes — slow down a little.' }
});
const port = process.env.PORT || 3000;

// Never cache protected pages/APIs — browsers heuristically cache HTML and
// GET responses, which broke the dynamic dashboard/status pages.
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

// Live under SESSION_BASE so the setting persists on a mounted volume. On
// Docker the app directory itself is read-only for the `node` user, so the
// old __dirname location silently discarded every admin change on restart.
const MAX_INSTANCES_FILE = path.join(SESSION_BASE, 'server-config.json');
const LEGACY_MAX_INSTANCES_FILE = path.join(__dirname, 'server-config.json');

// Settings keys a worker may change via dot commands (strict whitelist).
// Includes both schema dialects: 'chatai'/'antidelete' arrive from the
// command engine and are mapped in UPDATE_SETTINGS below.
const WORKER_EDITABLE_KEYS = ['autoreply', 'chatai', 'antideleteMsg', 'antidelete', 'antideleteStatus', 'antiTagStatus', 'autostatus', 'statusReact', 'groupAdmin', 'groupChatAI', 'reactEmojis', 'antilink', 'antivv', 'anticall', 'allow', 'block', 'persona', 'admins', 'mode', 'commandPrefix', 'voiceNotes', 'voiceReplies', 'imageAI', 'groupai', 'groupchatai', 'voicenotes', 'vn', 'prefix', 'commandprefix', 'presence', 'ghost'];

const { workerSettingsPayload, DEFAULT_REACTIONS } = require('./lib/worker-settings');
function loadMaxInstances() {
    // Clamp the env value too: a negative/zero MAX_INSTANCES used to make the
    // capacity check reject every start, leaving the platform unable to run
    // any bot at all.
    const env = Math.min(Math.max(1, parseInt(process.env.MAX_INSTANCES || '5', 10) || 5), 50);
    for (const file of [MAX_INSTANCES_FILE, LEGACY_MAX_INSTANCES_FILE]) {
        try {
            const c = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Number.isFinite(c.maxInstances)) return Math.min(Math.max(1, c.maxInstances | 0), 50);
        } catch (e) {}
    }
    return env;
}
let MAX_INSTANCES = loadMaxInstances();
function saveMaxInstances(n) {
    n = Math.min(Math.max(1, n | 0), 50);
    try {
        fs.writeFileSync(MAX_INSTANCES_FILE, JSON.stringify({ maxInstances: n }));
        MAX_INSTANCES = n; // only apply after the write succeeds
        return true;
    } catch (e) {
        console.warn('[Manager] saveMaxInstances failed:', e.message);
        return false;
    }
}
const instances = new Map(); // username -> { child, status, qr, ppUrl }
let keepAliveTimer = null;
let keepAliveState = null;   // keep-alive telemetry (surfaced on /health)
// Append-only audit trail for privileged actions (admin panel, user account).
const auditLog = new AuditLog({ file: path.join(SESSION_BASE, 'audit.log') });
const lastPairingCodeCache = new Map(); // username -> { code, phone, ts } — survives restarts
const startingLock = new Set(); // prevent duplicate spawns
const startupWatchdogs = new Map(); // username -> timeout handle
const crashCounts = new Map(); // username -> consecutive crash count

const recovery = require('./lib/worker-recovery').createRecovery({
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

// Call only after the requested stop or deletion has been persisted.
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
}

async function startUserBot(username, clearSession = false, force = false, phoneNumber = null) {
    if (!isValidUsername(username)) throw Object.assign(new Error('Invalid account name'), { status: 400 });
    if (replacingWorkers.has(username) || instances.get(username)?.stopRequested) return 'busy';
    const cooling = instances.get(username)?.retryAt;
    if (cooling && cooling > Date.now()) throw Object.assign(new Error('Connection retry is cooling down. Please wait.'), { status: 429 });
    if (shuttingDown) throw Object.assign(new Error('Server is shutting down'), { status: 503 });
    // `force` is used by the restart routes. The lock is held for the whole
    // lifetime of a live worker (see the exit handler), so without it a
    // restart of a RUNNING bot answered 409 "already starting" and the
    // dashboard's Restart button never did anything.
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
    if (rentalExpired(account)) {
        throw Object.assign(new Error('Rental expired'), { status: 403 });
    }
    clearPendingRestart(username);
    clearStartupWatchdog(username);
    lastPairingCodeCache.delete(username);

    // Wait for the old process to exit before opening another socket or
    // touching its credential files. A concurrent start is rejected.
    if (instances.has(username)) {
        const existing = instances.get(username);
        replacingWorkers.add(username);
        try {
            existing.status = 'stopping';
            await stopWorker(existing.child);
            const current = readDB()[username];
            if (existing.stopRequested || shuttingDown || !current?.running || current.suspended || current.createdAt !== account.createdAt || rentalExpired(current)) return 'busy';
            if (instances.get(username) === existing) instances.delete(username);
            startingLock.delete(username);
        } finally { replacingWorkers.delete(username); }
    }
    if (shuttingDown) return 'busy';
    if (instances.size >= MAX_INSTANCES && !instances.has(username)) return 'capacity';
    const orphans = require('./lib/worker-cleanup')({
        script: path.join(__dirname, 'bot_worker.js'), sessionBase: SESSION_BASE, username
    });
    // Orphan cleanup signals the process but does not wait for it.
    // Refuse to fork until it has gone away.
    if (orphans.length) throw Object.assign(new Error('Previous worker is shutting down. Retry shortly.'), { status: 503, code: 'WORKER_DRAINING' });

    startingLock.add(username);

    try {
        if (clearSession) {
            lastPairingCodeCache.delete(username);
            const sessionDir = path.join(SESSION_BASE, username);
            if (fs.existsSync(sessionDir)) {
                const files = fs.readdirSync(sessionDir);
                for (const f of files) fs.rmSync(path.join(sessionDir, f), { recursive: true, force: true });
            }
        }

        let onlineSince = null;
        const child = forkWorker(username, phoneNumber, undefined, workerSettingsPayload(readDB()[username]));

        child.on('message', (msg) => {
            const inst = instances.get(username);
            // A late message from a KILLED child must not mutate the replacement
            // instance (stale STATUS/QR/LOGGED_OUT would corrupt the new worker)
            if (!inst || inst.child !== child || inst.stopRequested || inst.status === 'stopping') return;

            switch (msg.type) {
                case 'STATUS':
                    inst.status = msg.status;
                    if (msg.status === 'online' || msg.status === 'connecting') inst.retryAt = null;
                    if (msg.status === 'connecting' && msg.newAttempt) inst.connectionStartedAt = Date.now();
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
                    break;
                case 'PAIRING_CODE':
                    if (!inst.phoneNumber || inst.phoneNumber !== msg.phone || !['starting','connecting','pairing'].includes(inst.status)) break;
                    inst.status = 'pairing';
                    inst.errorMsg = null;
                    inst.pairingCode = msg.code;
                    lastPairingCodeCache.set(username, { code: msg.code, phone: msg.phone, ts: Date.now(), worker: child });
                    console.log(`[Manager] Pairing code received for ${username}`);
                    break;
                case 'ACTIVITY':
                    inst.activity = require('./lib/command-activity').snapshot(msg.data || {});
                    break;
                case 'METRICS':
                    if (Number.isFinite(msg.rss) && Number.isFinite(msg.heapUsed)) {
                        inst.metrics = { rss: msg.rss, heapUsed: msg.heapUsed, cpuPercent: msg.cpuPercent, at: Date.now() };
                    }
                    break;
                case 'QR':
                    if (inst.phoneNumber || ['online','stopping','stopped'].includes(inst.status) || typeof msg.qr !== 'string' || !msg.qr || inst.qr === msg.qr) break;
                    inst.errorMsg = null;
                    inst.status = 'connecting';
                    inst.qr = msg.qr;
                    inst.qrDataUrl = null;
                    inst.qrRevision = crypto.randomUUID();
                    // Keep a quiet zone around the QR for scanners.
                    console.log(`[Manager] QR ready for ${username}`);
                    inst.qrRenderPromise = QRCode.toDataURL(msg.qr, { width: 560, margin: 4, errorCorrectionLevel: 'H' });
                    inst.qrRenderPromise.then(url => {
                        // Only commit if this QR is still the current one —
                        // a stale callback must not overwrite a newer QR
                        const current = instances.get(username);
                        if (current === inst && current.qr === msg.qr && current.status === 'connecting') current.qrDataUrl = url;
                    }).catch(e => {
                        console.error('[Manager] QR generation error:', e.message);
                        if (instances.get(username) === inst && inst.qr === msg.qr) inst.qrRenderPromise = null;
                    });
                    break;
                case 'PP_URL':
                    inst.ppUrl = msg.url;
                    try {
                        const avatarFile = path.join(SESSION_BASE, username, 'avatar.url');
                        fs.writeFileSync(avatarFile, msg.url, 'utf8');
                    } catch (e) {}
                    break;
                case 'ACCOUNT_INFO':
                    inst.phone = msg.phone;
                    inst.accountName = msg.name;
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
                    break;
                case 'CRASH': {
                    console.error(`[Manager] ${username} crashed (${msg.kind || 'code'}): ${msg.message || 'unknown'}`);
                    break;
                }
                case 'UPDATE_SETTINGS': {
                    // Worker applied a dot command (.autoreply off, .persona, .allow...).
                    // Persist it — strict whitelist, only keys a worker may ever change.
                    // Key dialect map: command engine speaks GitHub schema.
                    const changes = msg.changes || {};
                    const KEYMAP = {
                        chatai: 'autoreply',
                        antidelete: 'antideleteMsg',
                        persona: 'botInstructions',
                        groupai: 'groupChatAI',
                        groupchatai: 'groupChatAI',
                        voicenotes: 'voiceNotes',
                        vn: 'voiceNotes',
                        prefix: 'commandPrefix',
                        commandprefix: 'commandPrefix',
                        ghost: 'presence'
                    };
                    let committedSettings;
                    dbTransaction((db) => {
                        const u = db[username];
                        const active = instances.get(username);
                        if (!u || u.createdAt !== account.createdAt || active?.child !== child ||
                            active.stopRequested || active.status === 'stopping') throw new Error('Worker no longer owns account');
                        if (Object.hasOwn(changes, 'mode')) {
                            if (!['self', 'private', 'public'].includes(changes.mode)) throw new Error('Invalid command access');
                            u.modeVersion = 2;
                        }
                        for (const k of WORKER_EDITABLE_KEYS) {
                            if (Object.hasOwn(changes, k)) u[KEYMAP[k] || k] = changes[k];
                        }
                        if (Object.hasOwn(changes, 'persona')) u.persona = u.botInstructions;
                        u.updatedAt = Date.now();
                        if (u.suspended || violatesPolicy(u)) throw Error('Feature restricted by administrator');
                        committedSettings = workerSettingsPayload(u);
                    }).then(ok => {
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
                const { phoneNumber: restartPhone, stopRequested } = instances.get(username);
                lastPairingCodeCache.delete(username);
                // (audit L9) the starting lock spans the worker's lifetime —
                // only the CURRENT worker's exit may release it. A forced
                // restart kills the old child and forks a new one, and the
                // stale exit used to clear the new worker's lock, letting a
                // second spawn double-link the account (428 / MessageCounter).
                startingLock.delete(username);
                instances.delete(username);
                clearStartupWatchdog(username);
                if (!shuttingDown && !stopRequested && !replacingWorkers.has(username)) {
                    const plan = restartPlan(crashCounts.get(username), onlineSince === null ? 0 : Date.now() - onlineSince);
                    if (!plan) {
                        crashCounts.delete(username);
                        console.error(`[Manager] Repeated exits for ${username}. Pausing until manual restart. Session preserved.`);
                        recovery.queue(username, account.createdAt, 0, null, true);
                        return;
                    }
                    crashCounts.set(username, plan.failures);
                    console.log(`[Manager] Restarting ${username} in ${plan.delay / 1000}s`);
                    recovery.queue(username, account.createdAt, plan.delay, restartPhone);
                }
            } else if (!instances.has(username)) {
                // A stopped worker may have been removed before its exit event.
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
        } catch (e) {}

        instances.set(username, {
            child,
            status: "starting",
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

        // The exit handler owns restart scheduling. Never fork while the
        // watchdog's previous worker is still alive.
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
        // (audit L9) the lock now spans the worker's LIFETIME, not just this
        // synchronous function — a sync finally made it a no-op. Released in
        // the child 'exit' handler (and on stop/delete); released here if the
        // fork itself threw so the account isn't locked out forever.
        startingLock.delete(username);
        throw e;
    }
    return 'started';
}

app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
const sessionSecret = process.env.SESSION_SECRET;
let effectiveSecret = sessionSecret;
if (!effectiveSecret) {
    // Honor SESSION_DIR like the DB and session store do: a hard-coded
    // __dirname/session secret is not on the mounted volume, so every restart
    // minted a new secret and logged everyone out.
    const secretFile = path.join(SESSION_BASE, '.session_secret');
    try {
        if (fs.existsSync(secretFile)) effectiveSecret = fs.readFileSync(secretFile, 'utf8').trim();
        if (!effectiveSecret) {
            effectiveSecret = crypto.randomBytes(32).toString('hex');
            // Generate-and-persist works in EVERY environment (including
            // production on Fly/Render with a mounted disk) — a crash-loop
            // here is worse than a generated secret. Only a truly unwritable
            // home falls back to a per-boot secret (with a warning).
            try { fs.writeFileSync(secretFile, effectiveSecret); }
            catch (writeErr) { effectiveSecret = crypto.randomBytes(32).toString('hex'); }
        }
    } catch (e) { effectiveSecret = crypto.randomBytes(32).toString('hex'); }
    if (process.env.NODE_ENV === 'production') {
        console.warn('[Manager] ⚠️ SESSION_SECRET not set in production — using generated secret persisted to SESSION_DIR/.session_secret (survives restarts on a persistent disk). Set SESSION_SECRET explicitly for multi-instance deployments.');
    } else {
        console.warn('[Manager] ⚠️ WARNING: Using generated session secret. Set SESSION_SECRET for production persistence.');
    }
}
// File-backed store instead of the leaky MemoryStore: sessions survive
// restarts on a persistent disk and expired ones get swept.
const { FileSessionStore, webSessionDirectory } = require('./lib/session-store');
const sessionStore = new FileSessionStore({
    // Honor SESSION_DIR like lib/db.js and bot_worker.js do — a hard-coded
    // __dirname/session put web sessions outside a mounted volume and outside
    // the directory the smoke test isolates.
    dir: webSessionDirectory(SESSION_BASE),
    ttl: 24 * 60 * 60 * 1000
});
// Whether the session cookie may only travel over TLS.
//   COOKIE_SECURE=true  -> always secure (production behind TLS)
//   COOKIE_SECURE=false -> never secure (plain-HTTP LAN / reverse-proxy setups
//                          that terminate TLS elsewhere but forward plain HTTP)
//   unset               -> secure when NODE_ENV=production
app.use(session({
    store: sessionStore,
    secret: effectiveSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: secureCookiesEnabled(),
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000 // 24 hours
    }
}));

// Session-bound CSRF token. Only explicit page/bootstrap requests issue it.
function handsOutCsrf(req) {
    return ['/','/index.html','/login','/register','/register.html','/admin','/admin.html','/api/csrf'].includes(req.path);
}
function issueCsrfCookie(req, res) {
    res.cookie('av_csrf', req.session.csrf, {
        secure: secureCookiesEnabled(), httpOnly: false, sameSite: 'lax',
        path: '/', maxAge: 24 * 60 * 60 * 1000
    });
}
app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
        if (req.method !== 'GET' || !handsOutCsrf(req)) return next();
        // No session cookie can be issued over an untrusted HTTP connection
        // when Secure is required. Diagnose deployment rather than loop CSRF.
        if (req.path === '/api/csrf' && secureCookiesEnabled() && !req.secure) {
            return res.status(503).json({ code: 'COOKIE_TLS_REQUIRED', error: isRenderWeb() ? 'Render HTTPS is not recognized. Set TRUST_PROXY=1 and COOKIE_SECURE=true in the Render Environment dashboard, then redeploy.' : 'Secure session cookies require HTTPS. Check the reverse-proxy TLS and TRUST_PROXY configuration.' });
        }
        if (req.session.csrf) { issueCsrfCookie(req, res); return next(); }
        req.session.csrf = crypto.randomBytes(24).toString('hex');
        // Save before sending a bootstrap response, including streamed HTML.
        return req.session.save(err => {
            if (err) return res.status(503).json({ error: 'Could not initialize your session. Try again.' });
            issueCsrfCookie(req, res);
            next();
        });
    }
    const token = req.get('X-CSRF-Token') || (req.body && req.body._csrf) || '';
    const expected = req.session.csrf || '';
    const tokenBuf = Buffer.from(typeof token === 'string' ? token : '');
    const expectedBuf = Buffer.from(typeof expected === 'string' ? expected : '');
    const ok = expectedBuf.length > 0 && tokenBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(tokenBuf, expectedBuf);
    if (!ok) {
        return res.status(403).json({ status: 'error', code: 'CSRF_INVALID', message: 'Your security token has expired or changed. Retry after refreshing your session.' });
    }
    next();
});
// A second browser tab can change the session cookie between dashboard polls.
// Reject a stale page before returning another account's data to its controls.
function sessionContext(req) {
    return crypto.createHmac('sha256', effectiveSecret)
        .update('csrf-context:' + req.sessionID).digest('hex');
}
app.use('/api', (req, res, next) => {
    const expected = req.get('X-Session-Context');
    if (req.method === 'GET' && expected && expected !== sessionContext(req)) {
        return res.status(401).json({ error: 'Your session changed. Reload this page.' });
    }
    next();
});
function currentLogin(user, db) {
    if (!user || !Object.hasOwn(db, user.username)) return false;
    const row = db[user.username];
    return !row.suspended && (row.createdAt || 0) === (user.createdAt || 0) &&
        (row.passwordVersion || 0) === (user.passwordVersion || 0);
}

app.get('/api/csrf', (req, res) => {
    const context = sessionContext(req);
    res.set('Cache-Control', 'no-store');
    const user = req.session.user;
    const authenticated = !!user && currentLogin(user, readDB());
    res.json({ token: req.session.csrf, context, authenticated });
});

function requireUser(req, res, next) {
    if (!req.session.user) {
        // API endpoints must return JSON, not a redirect — otherwise the
        // dashboard's fetch follows the redirect and silently freezes
        if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Not authenticated.' });
        return res.redirect('/login');
    }
    let db;
    try { db = readDB(); }
    catch (e) { // fail closed: don't log the user out on a transient disk error
        console.error('[Manager] requireUser DB error:', e.message);
        if (req.path.startsWith('/api')) return res.status(503).json({ status: 'error', message: 'Service temporarily unavailable.' });
        return res.status(503).send('Service temporarily unavailable.');
    }
    if (!Object.hasOwn(db, req.session.user.username)) {
        req.session.destroy();
        if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Not authenticated.' });
        return res.redirect('/login');
    }
    // (audit L8) stale-cookie invalidation: when a username re-registers, the
    // account row is new. A session cookie issued to the PREVIOUS account
    // holder carries the old createdAt epoch — reject it.
    if (!currentLogin(req.session.user, db)) {
        req.session.destroy();
        if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Session expired. Please sign in again.' });
        return res.redirect('/login');
    }
    next();
}

function requireAdmin(req, res, next) {
    if (!req.session.user) {
        if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Not authenticated.' });
        return res.redirect('/login');
    }
    let db;
    try { db = readDB(); }
    catch (e) { // fail closed
        console.error('[Manager] requireAdmin DB error:', e.message);
        if (req.path.startsWith('/api')) return res.status(503).json({ status: 'error', message: 'Service temporarily unavailable.' });
        return res.status(503).send('Service temporarily unavailable.');
    }
    if (!db[req.session.user.username]?.isAdmin) {
        if (req.path.startsWith('/api')) return res.status(403).json({ status: 'error', message: 'Forbidden.' });
        return res.status(403).send('Forbidden');
    }
    next();
}

// Wrap async route handlers — Express doesn't catch async rejections and a
// hung request freezes the client's fetch forever
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Silent no-op assets the browser requests automatically — avoids harmless 404
// noise in both the server log and the browser console.
app.get('/favicon.ico', (req, res) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    res.type('image/png').set('Cache-Control', 'public, max-age=86400').send(png);
});
app.get('/favicon.svg', (req, res) => {
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#25D366"/><path d="${WHATSAPP_ICON_PATH}" fill="#fff"/></svg>`
    );
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow:'));

// Admin panel routes must require auth before static file serving can see admin.html
app.get(['/admin', '/admin.html'], requireUser, requireAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Serve static frontend assets (CSS, JS, SVG, etc.) from ./public
app.use(express.static(path.join(__dirname, 'public'), {
    index: false,
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        } else {
            res.setHeader('Cache-Control', 'public, max-age=3600');
        }
    }
}));

app.get(['/', '/index.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/login', (req, res) => {
    res.redirect('/');
});

// Pre-computed hash so the login handler always runs one bcrypt compare —
// unknown usernames must be indistinguishable from wrong passwords by timing.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
app.post(['/login', '/api/login'], loginLimiter, ah(async (req, res) => {
    const { username, password } = req.body || {};
    // Repeated form fields arrive as arrays — .trim() on an array used to
    // throw a TypeError (500) instead of rejecting the login.
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(401).json({ error: 'Invalid username or password.' });
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !isValidUsername(cleanUser) || !password || password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) return res.status(401).json({ error: 'Invalid username or password.' });
    
    const db = readDB();
    // Keep comparison work uniform, but never authenticate a placeholder.
    const storedHash = Object.hasOwn(db, cleanUser) && db[cleanUser].password;
    const pwHash = typeof storedHash === 'string' && storedHash ? storedHash : DUMMY_HASH;
    const pwMatch = await bcrypt.compare(password, pwHash);
    // Password verification yields to other requests, including account deletion.
    const current = readDB();
    const ok = pwMatch && pwHash !== DUMMY_HASH && Object.hasOwn(current, cleanUser) &&
        !current[cleanUser].suspended && current[cleanUser].createdAt === db[cleanUser].createdAt && current[cleanUser].password === pwHash;
    if (ok) {
        req.session.regenerate((regenErr) => {
            if (regenErr) {
                console.error('[Manager] login session regenerate failed:', regenErr.message);
                return res.status(503).json({ error: 'Session error. Please try again.' });
            }
            // (audit L8) bind the session to this account INSTANCE — a
            // re-registered username gets a fresh createdAt, which invalidates
            // cookies issued to the previous holder
            req.session.user = {
                username: cleanUser,
                createdAt: db[cleanUser].createdAt || 0,
                passwordVersion: db[cleanUser].passwordVersion || 0,
                // Session manager metadata (returned by /api/sessions).
                ip: req.ip || req.socket?.remoteAddress || null,
                ua: String(req.headers['user-agent'] || '').slice(0, 200),
                loginAt: Date.now()
            };
            req.session.csrf = crypto.randomBytes(24).toString('hex');
            const prevCookies = [].concat(res.getHeader('set-cookie') || []);
            res.setHeader('set-cookie', prevCookies.filter(c => !String(c).startsWith('av_csrf=')));
            res.cookie('av_csrf', req.session.csrf, {
                secure: secureCookiesEnabled(),
                httpOnly: false,
                sameSite: 'lax',
                path: '/',
                maxAge: 24 * 60 * 60 * 1000
            });
            // Persist BEFORE redirecting. express-session flushes the 302
            // headers while the store write is still queued, and browsers
            // follow the redirect immediately — the dashboard request then
            // read a not-yet-written session and bounced back to /login.
            req.session.save((saveErr) => {
                if (saveErr) {
                    console.error('[Manager] login session save failed:', saveErr.message);
                    return res.status(503).json({ error: 'Session error. Please try again.' });
                }
                if (req.is('application/json')) return res.json({ ok: true });
                res.redirect('/');
            });
        });
        return;
    }
    res.status(401).json({ error: 'Invalid username or password.' });
}));

app.patch('/api/account/profile', writeLimiter, requireUser, ah(async (req, res) => {
    const { username, createdAt } = req.session.user;
    const name = req.body?.displayName;
    if (typeof name !== 'string' || name.trim().length > 50 || /[\x00-\x1f\x7f]/.test(name)) {
        return res.status(400).json({ error: 'Use up to 50 characters on one line.' });
    }
    const saved = await dbTransaction(db => {
        if ((db[username]?.createdAt ?? 0) !== createdAt || !Object.hasOwn(db, username)) throw Error('Account changed');
        db[username].displayName = name.trim();
        db[username].updatedAt = Date.now();
    });
    if (!saved) return res.status(503).json({ error: 'Could not save your profile.' });
    res.json({ ok:true, displayName:name.trim() });
}));

app.post('/api/account/password', requireUser, loginLimiter, ah(async (req, res) => {
    const { username, createdAt } = req.session.user;
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || Buffer.byteLength(currentPassword) > 72 ||
        typeof newPassword !== 'string' || newPassword.length < 6 || Buffer.byteLength(newPassword) > 72) {
        return res.status(400).json({ error:'Use at least 6 characters and at most 72 UTF-8 bytes.' });
    }
    const original = readDB()[username];
    if (!await bcrypt.compare(currentPassword, original.password)) {
        return res.status(403).json({ error:'Current password is incorrect.' });
    }
    if (currentPassword === newPassword) return res.status(400).json({ error:'Choose a different password.' });
    const hash = await bcrypt.hash(newPassword, 10);
    const version = (original.passwordVersion || 0) + 1;
    let conflict = false;
    const saved = await dbTransaction(db => {
        const row = db[username];
        if (!row || (row.createdAt || 0) !== createdAt || row.password !== original.password || !currentLogin(req.session.user, db)) {
            conflict = true;
            throw Error('Account changed');
        }
        row.password = hash;
        row.passwordVersion = version;
        row.updatedAt = Date.now();
    });
    if (conflict) return res.status(409).json({error:'Account changed. Sign in again.'});
    if (!saved) return res.status(503).json({error:'Password could not be saved.'});
    req.session.user.passwordVersion = version;
    auditLog.record('user.password.change', username, {ip:req.ip});
    req.session.save(err => res.json({ok:true, signInRequired:!!err}));
}));

app.get(['/register', '/register.html'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'register.html'));
});

function isValidUsername(u) {
    return /^[a-z0-9]{2,20}$/.test(u);
}

app.post(['/register', '/api/register'], registerLimiter, ah(async (req, res) => {
    const { username, password } = req.body || {};
    // Repeated form fields arrive as arrays — reject them instead of letting
    // .trim() throw a TypeError (500).
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return res.status(400).json({ error: 'Username and password are required.' });
    if (password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'Password must be at least 6 characters and at most 72 UTF-8 bytes.' });

    // Invite-only registration: valid codes are INVITE_CODE env entries plus
    // admin-managed codes stored in the invite store (single-use/expiry aware).
    // This pre-check is UX only — the AUTHORITATIVE gate re-verifies and
    // consumes the code inside the serialized transaction below, so concurrent
    // registrations can't share a single-use code.
    if (inviteRequired()) {
        const envCodes = (process.env.INVITE_CODE || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
        if (!envCodes.length && !hasActiveInvites()) {
            return res.status(403).json({ error: 'Registration is currently closed. Contact the admin to get an invite code.' });
        }
        const invite = String(req.body.invite || '').trim().toUpperCase().slice(0, 64);
        const a = Buffer.from(invite);
        const envOk = envCodes.some((code) => {
            const b = Buffer.from(code);
            return a.length === b.length && crypto.timingSafeEqual(a, b);
        });
        if (!envOk && !findLiveInvite(invite)) {
            return res.status(403).json({ error: 'Invalid invite code. Contact the admin to get one.' });
        }
    }

    const cleanUser = username.trim().toLowerCase();
    if (!isValidUsername(cleanUser)) return res.status(400).json({ error: 'Username must be 2-20 alphanumeric characters.' });

    const hashed = await bcrypt.hash(password, 10);
    let taken = false;
    let inviteRejected = false;
    let consumedInviteCode = null;
    let saved = false;
    try {
        await runExclusive(async () => {
        const db = loadDB();
        // Never reassign credentials left by an incomplete account deletion.
        const oldDir = path.join(SESSION_BASE, cleanUser);
        if (Object.hasOwn(db, cleanUser) || instances.has(cleanUser) || replacingWorkers.has(cleanUser) ||
            (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length)) { taken = true; return; }
        const firstUser = Object.keys(db).length === 0;
        // The check, reservation and account save share the same queue as
        // all invite/account mutations. Reserve first so a power failure
        // cannot leave an active account with an unconsumed single-use invite.
        if (firstUser && adminUsernameList().length && !adminUsernameList().includes(cleanUser)) {
            inviteRejected = true;
            return;
        }
        if (!firstUser) {
            const invite = String(req.body.invite || '').trim().toUpperCase().slice(0, 64);
            const envCodes = (process.env.INVITE_CODE || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
            const a = Buffer.from(invite);
            const envOk = envCodes.some((code) => {
                const b = Buffer.from(code);
                return a.length === b.length && crypto.timingSafeEqual(a, b);
            });
            let matchedDbCode = null;
            if (!envOk) matchedDbCode = findLiveInvite(invite);
            if (!envOk && !matchedDbCode) { inviteRejected = true; return; }
            if (matchedDbCode) {
                consumedInviteCode = matchedDbCode;
            }
        }
        const activeInvites = loadInvites();
        const inviteEntry = consumedInviteCode ? activeInvites[consumedInviteCode] : null;
        const rentalDays = (inviteEntry && Number.isInteger(inviteEntry.rentalDays) && inviteEntry.rentalDays > 0) ? inviteEntry.rentalDays : null;
        const rentalExpiresAt = rentalDays ? Date.now() + rentalDays * 24 * 60 * 60 * 1000 : null;

        db[cleanUser] = { 
            password: hashed,
            createdAt: Date.now(), // (audit L8) instance epoch for stale-session invalidation
            autoreply: false,
            antideleteMsg: true,
            antideleteStatus: true,
            autostatus: true,
            statusReact: true,
            antiTagStatus: false,
            antivv: true,
            presence: 'auto',
            mode: 'self', modeVersion: 2,
            anticall: false,
            antilink: false,
            groupAdmin: false,
            groupChatAI: false,
            voiceNotes: false, imageAI: false, voiceReplies: false,
            commandPrefix: '.',
            isAdmin: adminUsernameList().includes(cleanUser) || firstUser,
            rentalDays,
            rentalExpiresAt,
            // Command-managed settings (dot commands, ported from GitHub version)
            allow: [],
            block: [],
            persona: '',
            admins: [],
            reactEmojis: DEFAULT_REACTIONS.join(','),
            botName: '',
            botInstructions: '',
            running: false
        };
        const oldUses = inviteEntry?.uses || 0;
        const oldClaimedAt = inviteEntry?.claimedAt;
        if (inviteEntry) {
            inviteEntry.uses = oldUses + 1;
            if (inviteEntry.maxUses && inviteEntry.uses >= inviteEntry.maxUses) inviteEntry.claimedAt = Date.now();
            saveInvites(activeInvites);
        }
        try { await saveDB(db); }
        catch (e) {
            if (inviteEntry) {
                try {
                    inviteEntry.uses = oldUses;
                    inviteEntry.claimedAt = oldClaimedAt;
                    saveInvites(activeInvites);
                } catch (rollbackError) {
                    console.error('[Manager] Could not roll back invite reservation:', rollbackError.message);
                }
            }
            throw e;
        }
        });
        saved = true;
    } catch (e) {
        console.error('[Manager] Registration transaction failed:', e.message);
    }
    // A failed transaction is an I/O problem, not a bad invite — check it
    // before the flags so a disk error isn't reported as an invalid code.
    if (!saved) return res.status(500).json({ error: 'Registration failed due to a server error. Please try again.' });
    if (inviteRejected) return res.status(403).json({ error: 'Invalid invite code. Contact the admin to get one.' });
    if (taken) return res.status(409).json({ error: 'Registration failed.' });
    // Fail-closed guard: if the transaction itself errored (disk trouble), no
    // account was created — don't send the user to login as if it worked.
    try { if (!readDB()[cleanUser]) return res.status(500).json({ error: 'Registration failed due to a server error. Please try again.' }); }
    catch (e) { return res.status(503).json({ error: 'Service temporarily unavailable. Please try again.' }); }
    // JSON/API clients (v2 frontend) expect a JSON response and an
    // authenticated session immediately; form clients expect the legacy
    // redirect to /login.
    if (req.is('application/json')) {
        const db2 = loadDB();
        const createdUser = db2[cleanUser] || {};
        const isFirstUser = Object.keys(db2).length === 1;
        return req.session.regenerate((regenErr) => {
            if (regenErr) {
                return res.status(503).json({ error: 'Session error. Please try again.' });
            }
            req.session.user = {
                username: cleanUser,
                createdAt: createdUser.createdAt || Date.now(),
                ip: req.ip || req.socket?.remoteAddress || null,
                ua: String(req.headers['user-agent'] || '').slice(0, 200),
                loginAt: Date.now()
            };
            req.session.csrf = crypto.randomBytes(24).toString('hex');
            const prevCookies = [].concat(res.getHeader('set-cookie') || []);
            res.setHeader('set-cookie', prevCookies.filter(c => !String(c).startsWith('av_csrf=')));
            res.cookie('av_csrf', req.session.csrf, {
                secure: secureCookiesEnabled(),
                httpOnly: false,
                sameSite: 'lax',
                path: '/',
                maxAge: 24 * 60 * 60 * 1000
            });
            req.session.save((saveErr) => {
                if (saveErr) {
                    return res.status(503).json({ error: 'Session error. Please try again.' });
                }
                res.status(201).json({ ok: true, isAdmin: !!createdUser.isAdmin, isFirstUser });
            });
        });
    }

    res.redirect('/login');
}));

// Apply settings to the worker only after the atomic database write succeeds.
async function saveUserSettings(user, change) {
    const { username, createdAt } = user;
    let settings, modeVersion, restricted;
    const saved = await dbTransaction(db => {
        if (!Object.hasOwn(db, username) || (db[username].createdAt || 0) !== createdAt) {
            throw new Error('Account changed while saving settings');
        }
        if (!currentLogin(user, db)) throw Error('Account changed');
        change(db);
        if (violatesPolicy(db[username])) {
            restricted = true;
            throw Error('Feature restricted by administrator');
        }
        const row = db[username];
        if (!row.groupAdmin) row.antilink = false;
        row.updatedAt = Date.now();
        settings = workerSettingsPayload(row);
        modeVersion = row.modeVersion;
    });
    if (restricted) throw Object.assign(Error('Restricted feature'), { status: 403 });
    if (!saved) return false;
    const child = instances.get(username)?.child;
    if (child?.connected) {
        try {
            child.send({ type: 'SETTINGS', settings }, err => {
                if (err) console.warn('[Manager] Could not sync worker settings:', err.message);
            });
        }
        catch (err) { console.warn('[Manager] Could not sync worker settings:', err.message); }
    }
    // The API needs the access schema version to preserve explicit self mode with listed admins.
    return { ...settings, modeVersion };
}

const ALLOWED_FEATURES = new Set(['autoreply', 'antideleteMsg', 'antideleteStatus', 'autostatus', 'statusReact', 'anticall', 'antilink', 'groupAdmin', 'antiTagStatus', 'antivv', 'mode']);
const ALLOWED_PRESENCE = new Set(['auto', 'none', 'off', 'online', 'typing', 'recording']);
app.post('/settings/toggle', writeLimiter, requireUser, ah(async (req, res) => {
    const { feature } = req.body || {};
    auditLog.record('user.setting.toggle', req.session.user.username, { ip: req.ip, feature });
    if (!feature || !ALLOWED_FEATURES.has(feature)) return res.status(400).json({ status: 'error', message: 'Invalid feature.' });
    const username = req.session.user.username;
    if (feature === 'autoreply' && !readDB()[username].autoreply && !getGroqStatus().configured) {
        return res.status(400).json({ status: 'error', message: 'ChatAI requires a server Groq API key.' });
    }
    let enabled;
    const saved = await saveUserSettings(req.session.user, (db) => {
        if (feature === 'mode') {
            // Legacy toggle restores restricted access when public commands are disabled.
            enabled = db[username].mode !== 'public';
            db[username].mode = enabled ? 'public' : (db[username].admins?.length ? 'private' : 'self');
            db[username].modeVersion = 2;
        } else {
            if (feature === 'antilink' && !db[username].groupAdmin) {
                // Anti-Link is a group-admin tool — it can only be switched on
                // while "Group Admin Tools" is enabled.
                enabled = false;
                db[username].antilink = false;
            } else {
                const current = workerSettingsPayload(db[username])[feature];
                const defaultOn = ['autostatus', 'statusReact', 'antivv'].includes(feature);
                db[username][feature] = !(current ?? defaultOn);
                enabled = db[username][feature];
            }
        }
        // Turning the group-admin tools off also disables anti-link: it is one
        // of those tools, so it must not stay active on its own.
        if (feature === 'groupAdmin' && !enabled && db[username].antilink) {
            db[username].antilink = false;
        }
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the setting. Try again.' });
    res.json({ status: 'ok', enabled });
}));

app.post('/settings/update-emojis', writeLimiter, requireUser, ah(async (req, res) => {
    const { emojis } = req.body || {};
    if (!emojis || typeof emojis !== 'string' || emojis.length > 500) {
        return res.status(400).json({ status: 'error', message: 'Invalid emoji input.' });
    }
    const parsed = parseEmojis(emojis);
    if (!parsed) return res.status(400).json({ status: 'error', message: 'Choose up to 10 emojis.' });
    const cleaned = parsed.join(', ');
    const username = req.session.user.username;
    const saved = await saveUserSettings(req.session.user, (db) => {
        db[username].reactEmojis = cleaned;
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the emojis. Try again.' });
    res.json({ status: 'ok' });
}));

app.post('/settings/bot-profile', writeLimiter, requireUser, ah(async (req, res) => {
    const { botName, botInstructions } = req.body || {};
    // Only update fields the request actually provided: a botName-only save
    // used to wipe the stored instructions with ''.
    const hasInstr = botInstructions !== undefined;
    const instr = hasInstr ? String(botInstructions ?? '').slice(0, 1000) : null;
    const username = req.session.user.username;
    const saved = await saveUserSettings(req.session.user, (db) => {
        // botName is only touched when explicitly provided — saving
        // instructions must not wipe an existing name
        if (botName !== undefined) db[username].botName = String(botName).trim().slice(0, 30);
        if (hasInstr) db[username].persona = db[username].botInstructions = instr;
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the instructions. Try again.' });
    res.json({ status: 'ok' });
}));

const EDITABLE_LISTS = new Set(['allow', 'block', 'admins']);
app.post('/settings/update-lists', writeLimiter, requireUser, ah(async (req, res) => {
    const { key, value } = req.body || {};
    auditLog.record('user.setting.list', req.session.user.username, { ip: req.ip, key });
    if (!key || !EDITABLE_LISTS.has(key) || typeof value !== 'string') return res.status(400).json({ status: 'error', message: 'Invalid input.' });
    const username = req.session.user.username;
    let cleaned;
    // 'persona' is NOT in EDITABLE_LISTS (only 'allow','block','admins'),
    // so this branch was unreachable dead code. Removed.
    {
        cleaned = value.split(/[\n,;\s.]+/).map(s => s.replace(/[^0-9]/g, '')).filter(v => v.length >= 8 && v.length <= 15);
        if (cleaned.length > 200) return res.status(400).json({ status: 'error', message: 'List too long (max 200 numbers).' });
    }
    const saved = await saveUserSettings(req.session.user, (db) => {
        db[username][key] = cleaned;
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the list. Try again.' });
    res.json({ status: 'ok' });
}));


// NOTE: the settings EXPORT was removed — there is no backup download
// endpoint anymore. Import stays so a settings file exported earlier can
// still be restored.
app.post('/api/backup/import', writeLimiter, requireUser, ah(async (req, res) => {
    const username = req.session.user.username;
    let result;
    try {
        result = backup.importUser(loadDB(), username, req.body || {});
    } catch (e) {
        return res.status(400).json({ status: 'error', message: e.message });
    }
    const saved = await saveUserSettings(req.session.user, (db) => {
        backup.importUser(db, username, req.body || {});
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not import the backup.' });
    res.json({ status: 'ok', applied: result.applied });
}));


app.post('/settings/presence', writeLimiter, requireUser, ah(async (req, res) => {
    const { presence } = req.body || {};
    if (!ALLOWED_PRESENCE.has(presence)) {
        return res.status(400).json({ status: 'error', message: 'Invalid presence value.' });
    }
    const username = req.session.user.username;
    const saved = await saveUserSettings(req.session.user, (db) => {
        db[username].presence = presence;
    });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the presence. Try again.' });
    res.json({ status: 'ok' });
}));

// The legacy dashboard and administrator routes share the same durable
// start path. A storage failure must never leave a new, untracked worker.
async function startFromDashboard(username, res, force = false) {
    const row = readDB()[username];
    if (row.suspended) return res.status(403).json({error:'Account suspended.'});
    if (rentalExpired(row)) return res.status(403).json({ status: 'error', message: 'Rental expired.' });
    if (replacingWorkers.has(username) || instances.get(username)?.stopRequested || (!force && startingLock.has(username))) {
        return res.status(409).json({ status: 'error', message: 'Bot is already running or changing state.' });
    }
    if (instances.size >= MAX_INSTANCES && !instances.has(username)) {
        return res.status(503).json({ status: 'error', message: 'No worker slots are available.' });
    }
    const saved = await dbTransaction(db => {
        if (!Object.hasOwn(db, username) || db[username].createdAt !== row.createdAt || db[username].suspended) throw new Error('Account changed');
        db[username].running = true;
        db[username].updatedAt = Date.now();
    });
    if (!saved) return res.status(503).json({ status: 'error', message: 'Could not save the requested start.' });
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
    if (started !== 'started') return res.status(started === 'busy' ? 409 : 503).json({ status: 'error', message: 'Cannot start the bot right now.' });
    res.json({ status: 'ok' });
}

app.post('/bot/start', writeLimiter, requireUser, ah(async (req, res) => {
    const username = req.session.user.username;
    await startFromDashboard(username, res);
}));

app.post('/bot/stop', writeLimiter, requireUser, ah(async (req, res) => {
    const username = req.session.user.username;
    const saved = await dbTransaction((db) => { if (!db[username]) return; db[username].running = false; });
    // Don't kill the worker if the state could not be persisted — otherwise a
    // reboot would auto-start the bot the user just stopped.
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the account state. Try again.' });
    await stopUserBot(username);
    res.json({ status: 'ok' });
}));

app.post(['/bot/restart', '/api/session/restart'], writeLimiter, requireUser, ah(async (req, res) => {
    auditLog.record('user.bot.restart', req.session.user.username, { ip: req.ip });
    const username = req.session.user.username;
    await startFromDashboard(username, res, true);
}));

app.post('/api/refresh-qr', writeLimiter, requireUser, ah(async (req, res) => {
    const username = req.session.user.username;
    await startFromDashboard(username, res, true);
}));

// (audit L4) logout is now POST + CSRF (the global CSRF middleware covers it) —
// a cross-site GET can no longer force a sign-out. GET /logout is a no-op
// redirect so stale bookmarks don't 404.
app.get('/logout', (req, res) => {
    res.redirect('/login');
});
function clearLoginCookies(res) {
    const options = { path: '/', sameSite: 'lax', secure: secureCookiesEnabled() };
    res.clearCookie('connect.sid', { ...options, httpOnly: true });
    res.clearCookie('av_csrf', options);
}
app.post('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return res.status(503).json({ error: 'Could not sign out. Try again.' });
        clearLoginCookies(res);
        res.redirect('/login');
    });
});
app.post('/api/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return res.status(503).json({ error: 'Could not sign out. Try again.' });
        clearLoginCookies(res);
        res.json({ ok: true });
    });
});

function adminTarget(req) {
    const { username } = req.body || {};
    const clean = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!isValidUsername(clean)) return null;
    let db;
    try { db = readDB(); } catch (e) { return null; } // fail closed
    return Object.hasOwn(db, clean) ? clean : null;
}

app.get('/api/admin/users', requireUser, requireAdmin, (req, res) => {
    const db = readDB();
    const users = Object.keys(db).map(u => {
        const inst = instances.get(u) || null;
        const data = db[u];
        const pairing = freshPairing(inst, lastPairingCodeCache.get(u));
        const v2Status = sessionStatus(inst, data, null, pairing);
        return {
            // v1 fields (legacy)
            username: u,
            suspended: !!data.suspended,
            blockedFeatures: data.blockedFeatures || [],
            renewalDue: !!expiryReminder(data),
            displayName: data.displayName || '',
            isAdmin: !!data.isAdmin,
            running: !!data.running,
            errorMsg: inst?.errorMsg || null,
            presence: data.presence || 'auto',
            features: {
                autoreply: !!data.autoreply,
                antideleteMsg: (('antideleteMsg' in data) ? data.antideleteMsg : data.antidelete) !== false,
                antideleteStatus: (('antideleteStatus' in data) ? data.antideleteStatus : data.antidelete) !== false,
                autostatus: data.autostatus !== false,
                statusReact: data.statusReact !== false,
                anticall: !!data.anticall,
                antilink: !!data.groupAdmin && !!data.antilink,
                groupAdmin: !!data.groupAdmin,
                antiTagStatus: !!data.antiTagStatus,
                antivv: data.antivv !== false,
                voiceNotes: !!data.voiceNotes, voiceReplies: !!data.voiceReplies, imageAI: !!data.imageAI,
                groupChatAI: !!data.groupChatAI,
                publicCommands: data.mode === 'public'
            },
            // v2-compat fields (new frontend)
            user_id: u,
            email: null,
            is_admin: !!data.isAdmin,
            created_at: data.createdAt ? new Date(data.createdAt).toISOString() : null,
            enabled: !!data.running && !rentalExpired(data),
            status: v2Status,
            updated_at: data.updatedAt ? new Date(data.updatedAt).toISOString() : null,
            rental_days: data.rentalDays || null,
            rental_expires_at: data.rentalExpiresAt ? new Date(data.rentalExpiresAt).toISOString() : null,
            rentalExpired: rentalExpired(data),
        };
    });
    console.log(`[Admin] users listed by ${req.session.user.username}: ${users.length}`);
    res.json({ users, activeCount: instances.size, maxCount: MAX_INSTANCES });
});

app.post('/api/admin/bot/start', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    auditLog.record('admin.bot.start', req.session.user.username, { ip: req.ip, target: adminTarget(req) });
    const username = adminTarget(req);
    if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
    await startFromDashboard(username, res);
}));

app.post('/api/admin/bot/stop', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    auditLog.record('admin.bot.stop', req.session.user.username, { ip: req.ip, target: adminTarget(req) });
    const username = adminTarget(req);
    if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
    const saved = await dbTransaction((db) => { if (!db[username]) return; db[username].running = false; });
    if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the account state. Try again.' });
    await stopUserBot(username);
    res.json({ status: 'ok' });
}));

app.post('/api/admin/bot/restart', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    auditLog.record('admin.bot.restart', req.session.user.username, { ip: req.ip, target: adminTarget(req) });
    const username = adminTarget(req);
    if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
    await startFromDashboard(username, res, true);
}));
app.post('/api/admin/user/delete', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    auditLog.record('admin.user.delete', req.session.user.username, { ip: req.ip, target: adminTarget(req) });
    const username = adminTarget(req);
    if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
    if (username === req.session.user.username) {
        return res.status(400).json({ status: 'error', message: 'You cannot delete your own account.' });
    }
    const db = loadDB();
    let deleted = false;
    const isLastAdmin = db[username]?.isAdmin && Object.values(db).filter(u => u.isAdmin).length <= 1;
    if (isLastAdmin) return res.status(400).json({ status: 'error', message: 'Cannot delete the last admin account.' });


    // Persist the deletion FIRST. The old order killed the worker and wiped
    // its session before this transaction; if the in-transaction last-admin
    // recount then refused to delete (a concurrent admin delete), the account
    // survived with a dead bot and no WhatsApp session.
    const txOk = await dbTransaction((db) => {
        if (!Object.hasOwn(db, username)) return;
        // Recount admins INSIDE the serialized transaction — the pre-transaction
        // snapshot could race a concurrent delete of the other admin.
        const isLastAdmin = db[username].isAdmin && Object.values(db).filter(u => u.isAdmin).length <= 1;
        if (isLastAdmin) return;
        delete db[username];
        deleted = true;
    });
    if (!txOk) {
        // (audit L7) the transaction errored — nothing was deleted and the
        // worker was not touched. Do NOT report success.
        return res.status(500).json({ status: 'error', message: 'Delete failed due to a server error. Try again.' });
    }
    if (!deleted) {
        return res.status(400).json({ status: 'error', message: 'Account no longer exists or is the last admin.' });
    }

    await stopUserBot(username);
    const sessionDir = path.join(SESSION_BASE, username);
    let dirRemoved = true;
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (e) {
        dirRemoved = false;
        console.error(`[Manager] Failed to remove session dir for ${username}:`, e.message);
    }
    console.log(`[Manager] Deleted user ${username}`);
    // (audit L7) leftover WhatsApp creds are a real (if secondary) failure —
    // surface it instead of a clean "ok"
    res.json(dirRemoved ? { status: 'ok' } : { status: 'ok', warning: 'Account deleted, but its session files could not be removed from disk.' });
}));

app.get('/api/admin/announcement', requireUser, requireAdmin, (req, res) => {
    res.json({ announcement: getAnnouncement() });
});

app.post('/api/admin/announcement', writeLimiter, requireUser, requireAdmin, (req, res) => {
    const { text } = req.body || {};
    auditLog.record('admin.announcement', req.session.user.username, { ip: req.ip, length: String(text || '').length });
    res.json({ status: 'ok', announcement: setAnnouncement(text) });
});

// An account can see where it is signed in and revoke every other session.
function deviceId(id) {
    return crypto.createHmac('sha256', effectiveSecret).update('dashboard-device:' + id).digest('hex');
}

app.delete('/api/sessions/:device', writeLimiter, requireUser, ah(async (req, res) => {
    const owner = req.session.user;
    const id = sessionStore.ids().find(key => deviceId(key) === req.params.device);
    const user = id && sessionStore.read(id)?.user;
    if (!user || user.username !== owner.username || !currentLogin(user, readDB())) {
        return res.status(404).json({error:'Session not found.'});
    }
    if (id === req.sessionID) return res.status(409).json({error:'Use Sign out for this browser.'});
    const failure = await new Promise(resolve => sessionStore.destroy(id, resolve));
    if (failure) return res.status(503).json({error:'Could not sign out this device.'});
    auditLog.record('user.sessions.revoke', owner.username, {ip:req.ip});
    res.json({ok:true});
}));

app.get('/api/sessions', requireUser, ah(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const username = req.session.user.username;
    const list = [];
    for (const id of (sessionStore.ids ? sessionStore.ids() : [])) {
        const sess = sessionStore.read ? sessionStore.read(id) : null;
        const u = sess && sess.user;
        if (!u || u.username !== username || (u.createdAt || 0) !== req.session.user.createdAt ||
            (u.passwordVersion || 0) !== (req.session.user.passwordVersion || 0)) continue;
        list.push({
            id: deviceId(id),
            current: id === req.sessionID,
            ip: u.ip || null,
            ua: u.ua || null,
            loginAt: u.loginAt || null,
            createdAt: u.createdAt || null
        });
    }
    list.sort((a, b) => Number(b.current) - Number(a.current) || (b.loginAt || 0) - (a.loginAt || 0));
    res.json({ status: 'ok', sessions: list });
}));

app.post('/api/sessions/revoke-all', requireUser, ah(async (req, res) => {
    const username = req.session.user.username;
    const targets = [];
    for (const id of (sessionStore.ids ? sessionStore.ids() : [])) {
        if (id === req.sessionID) continue; // keep the current session
        const sess = sessionStore.read ? sessionStore.read(id) : null;
        const u = sess && sess.user;
        if (!u || u.username !== username || (u.createdAt || 0) !== req.session.user.createdAt ||
            (u.passwordVersion || 0) !== (req.session.user.passwordVersion || 0)) continue;
        targets.push(id);
    }
    const failure = await new Promise(resolve => sessionStore.destroyMany(targets, resolve));
    if (failure) return res.status(503).json({ error: 'Could not revoke all sessions. Try again.' });
    auditLog.record('user.sessions.revoke-all', username, { ip: req.ip, revoked: targets.length });
    res.json({ status: 'ok', revoked: targets.length });
}));

app.get('/api/admin/audit', requireUser, requireAdmin, ah(async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    res.json({ status: 'ok', entries: await auditLog.tail(limit) });
}));

app.get('/api/admin/config', requireUser, requireAdmin, (req, res) => {
    res.json({ maxInstances: MAX_INSTANCES, groq: getGroqStatus() });
});

app.get(['/api/admin/groq-test', '/api/groq-test'], writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    const result = await testGroq();
    res.json({ ...result, status: result.ok ? 'success' : 'error', groq: getGroqStatus() });
}));
app.post('/api/admin/config', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
    auditLog.record('admin.config', req.session.user.username, { ip: req.ip, maxInstances: (req.body && req.body.maxInstances) });
    const n = parseInt((req.body && req.body.maxInstances), 10);
    if (!Number.isFinite(n) || n < 1 || n > 50) return res.status(400).json({ status: 'error', message: 'Max bots must be between 1 and 50.' });
    if (!saveMaxInstances(n)) return res.status(500).json({ status: 'error', message: 'Could not save the setting. Check the session directory permissions.' });
    console.log(`[Manager] Max instances changed to ${n} by ${req.session.user.username}`);
    res.json({ status: 'ok', maxInstances: MAX_INSTANCES });
}));

const ANNOUNCE_PATH = path.join(SESSION_BASE, 'announcement.json');
function readAnnouncement() {
    try {
        const j = JSON.parse(fs.readFileSync(ANNOUNCE_PATH, 'utf8'));
        // Older copies did not record their audience and may contain private text.
        return j.audience === 'all' && j.id && typeof j.text === 'string' ? j : null;
    } catch (e) { return null; }
}
function getAnnouncement() { return readAnnouncement()?.text || null; }
function setAnnouncement(text, notificationId = null) {
    const clean = String(text ?? '').trim().slice(0, 500);
    if (!clean) { fs.rmSync(ANNOUNCE_PATH, { force: true }); return null; }
    const tmp = ANNOUNCE_PATH + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({
        audience: 'all', text: clean, ts: Date.now(), notificationId,
        id: notificationId || '__announcement__' + crypto.randomUUID()
    }));
    fs.renameSync(tmp, ANNOUNCE_PATH);
    return clean;
}

function buildInviteLink(req, code) {
    let base = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (req.protocol + '://' + req.get('host'))).trim();
    if (base && !/^https?:\/\//i.test(base)) base = 'https://' + base;
    return base.replace(/\/+$/, '') + '/register?code=' + encodeURIComponent(code);
}

app.get('/api/admin/invites', requireUser, requireAdmin, (req, res) => {
    const invites = loadInvites();
    const list = Object.entries(invites).map(([code, e]) => {
        const st = inviteStatus(e);
        const active = st === 'active';
        const usedUp = Number.isFinite(e.maxUses) && e.maxUses > 0 && (e.uses || 0) >= e.maxUses;
        return {
            code, createdBy: e.createdBy || null, createdAt: e.createdAt || null,
            uses: e.uses || 0, maxUses: e.maxUses || null,
            expiresAt: e.expiresAt || null, revoked: !!e.revoked,
            status: st,
            // v2-compat fields
            id: code,
            rental_days: e.rentalDays || 30,
            rentalDays: e.rentalDays || 30,
            expires_at: e.expiresAt ? new Date(e.expiresAt).toISOString() : null,
            claimed_at: usedUp && e.claimedAt ? new Date(e.claimedAt).toISOString() : null,
            created_at: e.createdAt ? new Date(e.createdAt).toISOString() : null,
            active,
            inviteLink: buildInviteLink(req, code),
        };
    }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ invites: list });
});
// inviteTransaction() now rejects when the store can't be read/written (the
// old queue swallowed the error). Without these handlers the request would
// hang forever instead of returning a 5xx.
function inviteTxFailed(res, err) {
    console.error('[Invites] Transaction failed:', err.message);
    if (!res.headersSent) res.status(503).json({ status: 'error', message: 'Invite store temporarily unavailable.' });
}

// v2 frontend POSTs to /api/admin/invites (not /create) — share create logic.
function handleInviteCreate(req, res) {
    auditLog.record('admin.invite.create', req.session.user.username, { ip: req.ip, maxUses: (req.body || {}).maxUses, expiresInDays: (req.body || {}).expiresInDays, expiresInHours: (req.body || {}).expiresInHours });
    const body = req.body || {};
    const optionalInt = (value, max) => {
        if (value == null || value === '') return null;
        if (typeof value !== 'number' && typeof value !== 'string') return NaN;
        const n = Number(value);
        return Number.isInteger(n) && n > 0 && n <= max ? n : NaN;
    };
    // Preserve the legacy /create unlimited default and explicit multi-use codes.
    const maxUses = body.maxUses === undefined && !req.path.toLowerCase().replace(/\/$/, '').endsWith('/create')
        ? 1 : optionalInt(body.maxUses, 999);
    const rentalDays = optionalInt(body.rentalDays, 365) ?? 30;
    const days = optionalInt(body.expiresInDays, 3650);
    const hours = optionalInt(body.expiresInHours, 3650 * 24);
    if ([maxUses, rentalDays, days, hours].some(Number.isNaN) || (days && hours)) {
        return res.status(400).json({ error: 'Use positive whole numbers and specify expiry in either hours or days.' });
    }
    const lifetimeHours = days ? days * 24 : hours;
    let created = null;
    let createdEntry = null;
    let error = null;
    const createTx = inviteTransaction((invites) => {
        if (Object.keys(invites).length >= 200) { error = 'Too many invite codes. Delete some first.'; return; }
        const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
        const part = (n) => Array.from(crypto.randomBytes(n)).map(b => alphabet[b % alphabet.length]).join('');
        let code;
        do { code = 'INV-' + part(6); } while (invites[code]);
        const createdAt = Date.now();
        invites[code] = {
            createdAt,
            createdBy: req.session.user.username,
            uses: 0,
            maxUses,
            expiresAt: lifetimeHours ? createdAt + lifetimeHours * 3600000 : null,
            rentalDays,
            revoked: false
        };
        created = code;
        createdEntry = invites[code];
    });
    createTx.then(() => {
        if (error) return res.status(400).json({ status: 'error', message: error, error });
        if (!created) return res.status(503).json({ status: 'error', message: 'Invite store temporarily unavailable.', error: 'Invite store temporarily unavailable.' });
        console.log(`[Invites] Created invite by ${req.session.user.username}`);
        const url = buildInviteLink(req, created);
        res.json({ status: 'ok', ok: true, code: created, invite: createdEntry, url, inviteLink: url, expiresInHours: lifetimeHours, rentalDays: createdEntry.rentalDays || 30 });
    }).catch((err) => inviteTxFailed(res, err));
}
app.post('/api/admin/invites/create', writeLimiter, requireUser, requireAdmin, handleInviteCreate);
app.post('/api/admin/invites', writeLimiter, requireUser, requireAdmin, handleInviteCreate);
app.post('/api/admin/invites/revoke', writeLimiter, requireUser, requireAdmin, (req, res) => {
    const code = String((req.body || {}).id || (req.body || {}).code || '').trim().toUpperCase();
    auditLog.record('admin.invite.revoke', req.session.user.username, { ip: req.ip, code });
    let found = false;
    const revokeTx = inviteTransaction((invites) => {
        if (!invites[code]) return;
        invites[code].revoked = true;
        found = true;
    });
    revokeTx.then(() => {
        if (!found) return res.status(404).json({ status: 'error', message: 'Unknown invite code.', error: 'Invite not found.' });
        console.log(`[Invites] Revoked ${code} by ${req.session.user.username}`);
        res.json({ status: 'ok', ok: true, id: code });
    }).catch((err) => inviteTxFailed(res, err));
});
app.post('/api/admin/invites/delete', writeLimiter, requireUser, requireAdmin, (req, res) => {
    const code = String((req.body || {}).code || (req.body || {}).id || '').trim().toUpperCase();
    auditLog.record('admin.invite.delete', req.session.user.username, { ip: req.ip, code });
    let found = false;
    const deleteTx = inviteTransaction((invites) => {
        if (!invites[code]) return;
        delete invites[code];
        found = true;
    });
    deleteTx.then(() => {
        if (!found) return res.status(404).json({ status: 'error', message: 'Unknown invite code.' });
        console.log(`[Invites] Deleted ${code} by ${req.session.user.username}`);
        res.json({ status: 'ok' });
    }).catch((err) => inviteTxFailed(res, err));
});

app.get('/api/status', statusLimiter, requireUser, (req, res) => {
    const username = req.session.user.username;
    const active = !rentalExpired(readDB()[username]) && instances.get(username);
    const inst = active || { status: 'stopped', ppUrl: null, errorMsg: null };
    const showQr = freshQr(inst);
    res.json({
        status: inst.status,
        qr: showQr ? inst.qr : null,
        qrDataUrl: showQr ? inst.qrDataUrl || null : null,
        ppUrl: inst.ppUrl,
        errorMsg: inst.errorMsg,
        activeCount: instances.size,
        maxCount: MAX_INSTANCES,
        announcement: getAnnouncement()
    });
});

const registerCompatApi = require('./lib/compat-api');
registerCompatApi(app, {
    SESSION_BASE,
    loadDB,
    readDB,
    dbTransaction,
    instances,
    lastPairingCodeCache,
    getMaxInstances: () => MAX_INSTANCES,
    clearPendingRestart,
    replacingWorkers,
    startUserBot,
    stopUserBot,
    writeLimiter,
    requireUser,
    requireAdmin,
    ah,
    auditLog,
    saveUserSettings,
    readAnnouncement,
    setAnnouncement,
    isValidUsername,
    config,
});

const memUsage = () => ({
    rss: Math.round(process.memoryUsage().rss / 1024 / 1024),
    heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
    heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
});

function workerMemory() {
    let rss = 0, heapUsed = 0, cpuPercent = 0, reported = 0;
    for (const { metrics } of instances.values()) {
        if (!metrics || Date.now() - metrics.at > 90000) continue;
        reported++;
        rss += metrics.rss;
        heapUsed += metrics.heapUsed;
        cpuPercent += metrics.cpuPercent || 0;
    }
    return { rss: Math.round(rss), heapUsed: Math.round(heapUsed),
        cpuPercent: Math.round(cpuPercent * 10) / 10, reported, total: instances.size };
}

function checkMemoryWarn() {
    const mem = process.memoryUsage();
    const totalMb = Math.round(mem.rss / 1024 / 1024);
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
        // Recheck the latest row so a concurrent renewal cannot stop a paid account.
        const current = readDB();
        await Promise.all(expired.map(async ([name]) => {
            if (!rentalExpired(current[name], now)) return;
            await stopUserBot(name);
        }));
    } catch (err) {
        console.error('[Rental] Could not finish expiration sweep:', err.message);
    }
}

// Liveness: the process is up. Never touches the DB — a liveness probe that
// fails on a slow disk restarts a healthy process.
app.get('/livez', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
});

// Readiness: the service can actually serve traffic (DB readable/writable,
// session dir writable). The generated blueprint still points its
// healthCheckPath at /health.
app.get('/readyz', (req, res) => {
    const checks = {};
    let ok = true;
    try {
        readDB(); // Includes JSON validation. The DB is initialized before listen().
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

app.get('/api/admin/performance', requireUser, requireAdmin, (req, res) => {
    const manager = memUsage();
    const workers = workerMemory();
    const commands = { received: 0, processed: 0, failed: 0, acknowledged: 0, submitted: 0, rejected: 0 };
    for (const inst of instances.values()) {
        for (const key of Object.keys(commands)) commands[key] += inst.activity?.[key] || 0;
    }
    res.json({ manager, workers, commands, totalRssMb: manager.rss + workers.rss });
});

app.get('/health', (req, res) => {
    checkMemoryWarn();
    let authed = req.session?.user;
    if (authed) {
        try { if (!currentLogin(authed, readDB())) authed = null; }
        catch { authed = null; }
    }
    res.json({
        status: 'ok',
        uptime: process.uptime(),
        activeBots: instances.size,
        maxBots: MAX_INSTANCES,
        memory: memUsage(),

        groq: { configured: getGroqStatus().configured },
        // Keep-alive telemetry: a background job with no visible signal is
        // indistinguishable from one that silently died.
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

// SPA & API 404 fallback
app.use((req, res, next) => {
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
    // Honor body-parser/Express client errors (malformed JSON = 400, payload
    // too large = 413) instead of masking every one as a 500.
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
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    recovery.close();
    startupWatchdogs.forEach(tid => clearTimeout(tid));
    startupWatchdogs.clear();
    // Graceful first: the worker flushes its recovery cache on SIGTERM, so a
    // restart does not lose the media metadata `.vv`/anti-delete rely on.
    // Only workers that ignore SIGTERM get SIGKILLed afterwards.
    const children = Array.from(instances.values()).map(i => i.child).filter(Boolean);
    for (const child of children) {
        try { child.kill('SIGTERM'); } catch (e) {}
    }
    const killTimer = setTimeout(() => {
        for (const child of children) {
            try {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch (e) {}
        }
    }, 8000);
    if (killTimer.unref) killTimer.unref();
}
async function shutdown() {
    if (shuttingDown) return;
    const children = Array.from(instances.values()).map(i => i.child).filter(Boolean);
    cleanup();
    const exited = Promise.all(children.map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', resolve);
        child.once('error', resolve);
    })));
    let deadline;
    try { await Promise.race([exited, new Promise(resolve => { deadline = setTimeout(resolve, 9000); })]); }
    finally { clearTimeout(deadline); }
    process.exit(0);
}
process.on('SIGINT', () => { shutdown(); });
process.on('SIGTERM', () => { shutdown(); });

app.listen(port, () => {
    console.log(`[Manager] Multi-user dashboard running at http://localhost:${port}`);

    // Backward compatibility: redirect any legacy requests on port 3001 to main port
    const legacyPort = 3001;
    if (Number(port) !== legacyPort && !process.env.SESSION_DIR) {
        try {
            const http = require('http');
            const legacyServer = http.createServer((req, res) => {
                const hostHeader = req.headers.host || '';
                const hostWithoutPort = hostHeader.split(':')[0] || 'localhost';
                res.writeHead(301, {
                    Location: `http://${hostWithoutPort}:${port}${req.url}`
                });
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

    // Keep-alive: self-ping the PUBLIC url so hosts that sleep on idle
    // (Render Free spins down after 15 min without inbound traffic) never
    // reach their idle window. The platform is detected automatically
    // (RENDER / RAILWAY / FLY / REPL_ID) and the platform-provided public
    // url is used when PUBLIC_URL is not set — see lib/keepalive.js.
    const keepAlive = startKeepAlive({ log: (m) => console.log(m) });
    keepAliveState = keepAlive.state;
    keepAliveTimer = setInterval(() => {
        checkMemoryWarn();
    }, 10 * 60 * 1000);

    void checkRentalExpirations();
    const rentalTimer = setInterval(checkRentalExpirations, 60 * 1000);
    if (rentalTimer.unref) rentalTimer.unref();

    // Auto-write the Render blueprint so the deployed config never drifts from
    // what the app actually needs (public URL, keep-alive settings, health
    // path). On Render Free the filesystem is ephemeral, so this is a
    // convenience — the file must be committed locally (npm run render:init).
    try {
        const { writeRenderConfig } = require('./lib/render-config');
        const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim();
        const res = writeRenderConfig({
            appDir: __dirname,
            overrides: renderUrl ? { publicUrl: renderUrl } : {}
        });
        if (res.changed) {
            console.log(`[Manager] Render blueprint refreshed: ${res.path}`);
            if (process.env.RENDER) {
                console.log('[Manager] NOTE: that file is ephemeral on Render Free — run `npm run render:init` locally and commit it to keep the blueprint in sync.');
            }
        }
    } catch (e) {
        console.warn('[Manager] Could not refresh the Render blueprint:', e.message);
    }

    // Reap orphaned worker processes left by a force-killed previous manager.
    // A fresh boot has an empty instances map, so without this it would fork a
    // SECOND worker for an account whose orphan is still connected, causing
    // MessageCounterError ("Key used already") and 428 disconnects. Reap only
    // this installation's session-directory workers, preserving test workers
    // and other installations.
    require('./lib/worker-cleanup')({ script: path.join(__dirname, 'bot_worker.js'), sessionBase: SESSION_BASE });

    recovery.boot();
});




