/**
 * AutoViewer — Bot Worker
 * Manages one WhatsApp account socket and dispatches events to lib/worker/*.
 */

// WhatsApp auth-state files are credentials: keep everything private to the service user.
process.umask(0o077);

const P = require('pino');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('node:crypto');
const { RecoveryCache } = require('./lib/store');
const makeHandleOwnerCommand = require('./commands');
const { commandContent, parseCommand, commandDeduper, hasCommandPrefix, isSingleEmoji } = require('./lib/command-parser');
const { resolveCommand } = require('./lib/command-registry');
const { commandContentStyle } = require('./lib/command-style');
const { createGroqAI } = require('./lib/groqAI');
const { rateLimitDelay } = require('./lib/backoff');
const { WORKER_SETTINGS_KEYS: SETTINGS_KEYS, DEFAULT_REACTIONS, workerSettingsPayload } = require('./lib/worker-settings');
const copyNForward = require('./lib/forward');
const { resolveBrowserMode, resolveBrowserTuple, isAndroidBrowser, requestAndroidCompanionPairingCode } = require('./lib/worker/socket-config');
const { unwrapContent, createAuthorResolver, prepareRecoveredContent, filterAppendBatch } = require('./lib/worker/message-utils');
const { handleAntiViewOnce, findViewOnce, isViewOnceTarget } = require('./lib/worker/anti-viewonce');
const { handleAntiDelete } = require('./lib/worker/anti-delete');
const { extractEditPayload, handleAntiEdit } = require('./lib/worker/anti-edit');
const { markStatusAsViewed, handleStatusAutomation, handleStatusHistorySync } = require('./lib/worker/status-handler');
const { handleAntiLink } = require('./lib/worker/antilink');
const { handleAutoReply } = require('./lib/worker/ai-handler');

// Every call owns one account lifetime. Keep mutable state inside this scope.
function createAccount({ userId, phone, send, exit, initialSettings, loadLibrary = () => import('baileys') }) {
    if (!/^[a-z0-9]{2,20}$/.test(userId)) throw new Error('Invalid account name');

    const BENIGN_PATTERNS = [/Decrypted.*closed session/, /Closing open session/];
    function logFwd(...args) {
        try {
            const str = args.map(a => {
                if (a instanceof Error) return a.stack || a.message || String(a);
                if (typeof a === 'object' && a !== null) {
                    try { return JSON.stringify(a); } catch { return String(a); }
                }
                return String(a);
            }).join(' ');
            if (BENIGN_PATTERNS.some(p => p.test(str))) return;
            send({ type: 'LOG', data: str });
        } catch {}
    }
    const console = { log: logFwd, warn: logFwd, error: logFwd };

    const acceptCommand = commandDeduper();
    const acceptAI = commandDeduper(300000, 1024);
    const acceptAntiVV = commandDeduper(300000, 512);
    const acceptAntiVVNotice = commandDeduper(300000, 512);
    const activity = require('./lib/command-activity').createActivity(data => sendToParent({ type: 'ACTIVITY', data }));
    const settingsRequests = new Map();
    const notificationReceipts = new Map();
    const healedSessions = new Set();
    const _lidPnCache = new Map();

    let pendingPhoneNumber = phone ? String(phone).replace(/\D/g, '') : null;
    let isPairingCodeRequested = false;
    let pairingReadySocket = null;
    let activeBrowser = null;
    let activeBrowserMode = 'android';
    let unlinking = false;

    const SESSION_BASE = process.env.SESSION_DIR || path.join(__dirname, 'session');
    const sessionDir = path.join(SESSION_BASE, userId);
    if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
    const DB_PATH = path.join(SESSION_BASE, 'users.json');

    let Baileys;
    let jidNormalizedUser = (jid) => {
        if (!jid) return '';
        const [user, server] = String(jid).split('@');
        if (!server) return user;
        return `${user.split(':')[0]}@${server === 'c.us' ? 's.whatsapp.net' : server}`;
    };

    async function loadBaileys() {
        if (!Baileys) {
            Baileys = await loadLibrary();
            if (typeof Baileys.makeWASocket !== 'function' && typeof Baileys.default === 'function') {
                Baileys = { ...Baileys, makeWASocket: Baileys.default };
            }
            if (Baileys.jidNormalizedUser) jidNormalizedUser = Baileys.jidNormalizedUser;
        }
        return Baileys;
    }

    const resolveAuthorJid = createAuthorResolver(loadBaileys, _lidPnCache);
    const markViewed = (sock, m) => markStatusAsViewed(sock, m, { jidNormalizedUser, resolveAuthorJid, log: console });
    const recoverContent = (sock, oldMsg, displayJid, isStatus) =>
        prepareRecoveredContent(sock, oldMsg, displayJid, isStatus, loadBaileys, console);

    let connectAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000 });
    try {
        const proxyUrl = process.env.SOCKS5_PROXY || process.env.HTTPS_PROXY || process.env.PROXY || process.env.ALL_PROXY || '';
        if (proxyUrl) {
            if (proxyUrl.startsWith('socks')) {
                const { SocksProxyAgent } = require('socks-proxy-agent');
                connectAgent = new SocksProxyAgent(proxyUrl);
            } else {
                const { HttpsProxyAgent } = require('https-proxy-agent');
                connectAgent = new HttpsProxyAgent(proxyUrl);
            }
            console.log(`[Worker:${userId}] Using proxy: ${proxyUrl.replace(/\/\/.*@/, '//***@')}`);
        }
    } catch (e) {
        process.stderr.write(`[Worker:${userId}] Proxy setup failed: ${e.message}\n`);
    }

    const userSettings = {
        autoreply: false,
        antideleteMsg: true,
        antideleteStatus: true,
        antiedit: true,
        autostatus: true,
        statusReact: true,
        antiTagStatus: false,
        antivv: true,
        antivvDm: true,
        antivvGroups: true,
        antivvGroupOverrides: {},
        antilink: false,
        groupAdmin: false,
        groupChatAI: false,
        voiceNotes: false,
        imageAI: false,
        voiceReplies: false,
        commandPrefix: '.',
        reactEmojis: DEFAULT_REACTIONS.join(','),
        presence: 'auto',
        mode: 'self',
        anticall: false,
        botName: '',
        botInstructions: '',
        allow: [],
        block: [],
        persona: '',
        admins: [],
        browserMode: 'android'
    };

    function applySettings(settings) {
        const previousPersona = userSettings.botInstructions || userSettings.persona;
        const wasEnabled = userSettings.autoreply;
        for (const key of SETTINGS_KEYS) {
            if (Object.hasOwn(settings, key) && settings[key] !== undefined) userSettings[key] = settings[key];
        }
        if (previousPersona !== (userSettings.botInstructions || userSettings.persona) ||
            (wasEnabled && !userSettings.autoreply)) ai.clearAllHistory();
    }

    function refreshSettings() {
        if (initialSettings) return;
        try {
            if (fs.existsSync(DB_PATH)) {
                const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
                if (db[userId]) {
                    applySettings(workerSettingsPayload(db[userId]));
                    userSettings.mode = require('./lib/command-access').accessMode(db[userId]);
                }
            }
        } catch (e) {
            console.error(`[Worker:${userId}] Settings Refresh Error:`, e.message);
        }
    }

    function sendToParent(msg) {
        try { send(msg); } catch {}
    }

    function sendAndFlush(msg, timeoutMs = 500) {
        return new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, timeoutMs);
            if (timer.unref) timer.unref();
            try {
                if (typeof send === 'function' && send.length >= 2) send(msg, finish);
                else { send(msg); finish(); }
            } catch { finish(); }
        });
    }

    const ai = createGroqAI();
    const handleOwnerCommand = makeHandleOwnerCommand({
        userSettings,
        sendToParent,
        persistSettings: changes => new Promise(resolve => {
            if (shuttingDown || settingsRequests.size >= 8) return resolve(false);
            const requestId = crypto.randomUUID();
            const timer = setTimeout(() => { settingsRequests.delete(requestId); resolve(false); }, 10000);
            settingsRequests.set(requestId, { resolve, timer });
            try {
                send({ type: 'UPDATE_SETTINGS', changes, requestId }, err => {
                    if (err) { clearTimeout(timer); settingsRequests.delete(requestId); resolve(false); }
                });
            } catch { clearTimeout(timer); settingsRequests.delete(requestId); resolve(false); }
        }),
        loadBaileys,
        clearHistory: ai.clearHistory,
        clearAllHistory: ai.clearAllHistory,
        getCurrentSocket: () => currentSocket,
        getStatusStore: () => _statusStoreFacade,
        getMsgStore: () => _msgStoreFacade,
        markStatusAsViewed: markViewed,
        getOwnerJid: () => _ownerJid,
        copyNForward,
        historyKey: ai.historyKey
    });

    const _msgStoreFacade = {
        has: id => _recoveryCache.hasMessage(id),
        get: id => _recoveryCache.getMessage(id)
    };
    const _statusStoreFacade = {
        get size() { return _recoveryCache.statuses.size; },
        has: id => _recoveryCache.hasStatus(id),
        get: id => _recoveryCache.getStatus(id),
        values: () => _recoveryCache.statusEntries()
    };

    let presenceTimer = null;
    let pokeTimer = null;
    let lastChatJid = null;
    const reactThrottle = { lastAt: 0 };

    function clearPresence() {
        if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
        if (pokeTimer) { clearTimeout(pokeTimer); pokeTimer = null; }
    }

    function pokePresence(sock) {
        if (!sock) return;
        const mode = userSettings.presence || 'auto';
        if (mode === 'typing' || mode === 'recording') {
            if (!lastChatJid) return;
            const action = mode === 'typing' ? 'composing' : 'recording';
            sock.sendPresenceUpdate(action, lastChatJid)
                .then(() => console.log(`[Presence] ${action} -> ${lastChatJid.split('@')[0]}`))
                .catch(e => console.error('[Presence] Error:', e.message));
        } else if (mode === 'online') {
            if (sock.authState?.creds?.me && !sock.authState.creds.me.name) {
                sock.authState.creds.me.name = sock.user?.name || userSettings.botName || 'WhatsApp User';
            }
            sock.sendPresenceUpdate('available').catch(e => console.error('[Presence] Error:', e.message));
        }
    }

    function applyPresence(sock) {
        clearPresence();
        if (!sock) return;
        const mode = userSettings.presence || 'auto';
        const prevMode = applyPresence._lastMode;
        applyPresence._lastMode = mode;

        if (sock.authState?.creds?.me && !sock.authState.creds.me.name) {
            sock.authState.creds.me.name = sock.user?.name || userSettings.botName || 'WhatsApp User';
        }

        if (mode === 'typing' || mode === 'recording') {
            if (prevMode === 'online' || prevMode === 'available') {
                sock.sendPresenceUpdate('unavailable').catch(() => {});
            }
            if (!lastChatJid) return;
            const action = mode === 'typing' ? 'composing' : 'recording';
            sock.sendPresenceUpdate(action, lastChatJid).catch(e => console.error('[Presence] Error:', e.message));
        } else if (mode === 'online' || mode === 'available') {
            const push = async () => {
                try { await sock.sendPresenceUpdate('available'); } catch (e) { console.error('[Presence] Error:', e.message); }
            };
            push();
            presenceTimer = setInterval(push, 25000);
            if (presenceTimer.unref) presenceTimer.unref();
        } else {
            const push = async () => {
                try { await sock.sendPresenceUpdate('unavailable'); } catch (e) { console.error('[Presence] Error:', e.message); }
            };
            push();
            presenceTimer = setInterval(push, 25000);
            if (presenceTimer.unref) presenceTimer.unref();
            console.log('[Presence] Phone notifications: companion kept unavailable');
        }
    }

    async function triggerPairingCode(sock, phone) {
        if (!sock || sock !== currentSocket || sock !== pairingReadySocket || !phone ||
            phone !== pendingPhoneNumber || isPairingCodeRequested || hasSession ||
            sock.authState?.creds?.registered) return;
        isPairingCodeRequested = true;
        sendToParent({ type: 'STATUS', status: 'connecting' });
        try {
            const cleanPhone = String(phone).replace(/\D/g, '');
            const code = isAndroidBrowser(activeBrowser)
                ? await requestAndroidCompanionPairingCode(sock, Baileys, cleanPhone)
                : await sock.requestPairingCode(cleanPhone);
            if (currentSocket !== sock || pendingPhoneNumber !== phone || hasSession) return;
            sendToParent({ type: 'PAIRING_CODE', code, phone });
            console.log(`[Worker:${userId}] Pairing code generated`);
        } catch (e) {
            if (currentSocket !== sock || pendingPhoneNumber !== phone) return;
            isPairingCodeRequested = false;
            const reason = e?.output?.statusCode || e?.data || e?.message || 'unknown';
            console.error(`[Worker:${userId}] Pairing code request failed: ${reason}`);
            sendToParent({ type: 'ERROR', code: 500, message: 'Could not generate pairing code. Retry in a moment.' });
        }
    }

    async function receive(msg) {
        if (shuttingDown || !msg || typeof msg !== 'object') return;
        if (msg.type === 'UNLINK') {
            const sock = currentSocket;
            let ok = false;
            unlinking = true;
            try {
                if (sock?.logout) { await sock.logout(); ok = true; }
            } catch { /* Manager still removes local credentials after exit. */ }
            try { await sendAndFlush({ type: 'UNLINK_RESULT', ok }); }
            finally { unlinking = false; }
            return;
        }
        if (msg.type === 'SETTINGS_ACK') {
            const request = settingsRequests.get(msg.requestId);
            if (!request) return;
            clearTimeout(request.timer);
            settingsRequests.delete(msg.requestId);
            request.resolve(msg.ok === true);
            if (msg.ok && msg.settings) {
                const prevPresence = userSettings.presence;
                applySettings(msg.settings);
                if ('presence' in msg.settings && currentSocket && userSettings.presence !== prevPresence) {
                    applyPresence(currentSocket);
                }
            }
            return;
        }
        if (msg.type === 'SEND_NOTIFICATION') {
            const text = msg.text || '';
            const ownerJid = _ownerJid || (currentSocket?.authState?.creds?.me?.id ? jidNormalizedUser(currentSocket.authState.creds.me.id) : null);
            if (currentSocket && ownerJid && text) {
                const sock = currentSocket;
                let messageId;
                try {
                    messageId = Baileys.generateMessageIDV2(sock.user?.id);
                    if (notificationReceipts.size >= 256) notificationReceipts.delete(notificationReceipts.keys().next().value);
                    notificationReceipts.set(messageId, { id: msg.notificationId, expires: Date.now() + 3600000 });
                    await sock.sendMessage(ownerJid, { text }, { messageId });
                } catch (e) {
                    notificationReceipts.delete(messageId);
                    console.error(`[Worker:${userId}] Notification send failed:`, e.message);
                }
            }
            return;
        }
        if (msg.type === 'REQUEST_PAIRING_CODE') return;
        if (msg.type !== 'SETTINGS' || !msg.settings || typeof msg.settings !== 'object') return;
        const prevPresence = userSettings.presence;
        applySettings(msg.settings);
        if ('presence' in msg.settings && currentSocket && userSettings.presence !== prevPresence) {
            applyPresence(currentSocket);
        }
        sendToParent({ type: 'LOG', data: 'Settings updated' });
    }

    if (initialSettings) {
        for (const key of SETTINGS_KEYS) {
            if (Object.hasOwn(initialSettings, key)) userSettings[key] = initialSettings[key];
        }
    } else refreshSettings();

    let retryCount = 0;
    const MAX_RETRIES = 15;
    const BASE_DELAY = 2000;
    const QR_RETRY_DELAY = 15000;
    let rateLimitAttempts = 0;
    let hasSession = false;

    let starting = false;
    let startingTimer = null;
    let reconnectTimer = null;
    let replayTimer = null;
    let currentSocket = null;
    let shuttingDown = false;
    let pendingCredentialWrites = Promise.resolve();
    const keyWrites = new Set();
    let _ownerJid = null;

    let recoveryCacheLoaded = false;
    const _recoveryCache = new RecoveryCache({
        file: path.join(sessionDir, 'recovery-cache.json'),
        log: (m) => console.log(`[Worker:${userId}] RecoveryCache: ${m}`)
    });
    const _revokedIds = new Set();
    const _editedAlerts = new Set();
    const _alertedStatus = new Map();
    const STATUS_ALERT_TTL = 60 * 60 * 1000;
    const _reactedStatus = new Map();
    const STATUS_REACT_TTL = 60 * 60 * 1000;
    const antilinkWarns = new Map();
    const aiReplyCooldown = new Map();
    const aiRepliesInFlight = new Map();
    const MAX_AI_IN_FLIGHT = 2;
    const AI_REPLY_COOLDOWN_MS = 4000;

    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        _recoveryCache.purgeExpired();
        for (const [key, row] of antilinkWarns) if (row.expires <= now) antilinkWarns.delete(key);
        for (const [k, t] of aiReplyCooldown) if (now - t > 60000) aiReplyCooldown.delete(k);
    }, 60000).unref?.();

    const cachePurgeTimer = setInterval(() => {
        _lidPnCache.clear();
        healedSessions.clear();
        _revokedIds.clear();
        _editedAlerts.clear();
        _alertedStatus.clear();
        _reactedStatus.clear();
        console.log(`[Worker:${userId}] Cache purge complete (2-day interval).`);
    }, 2 * 24 * 60 * 60 * 1000);
    cachePurgeTimer.unref();

    async function start() {
        if (starting || shuttingDown) return;
        starting = true;
        sendToParent({ type: 'STATUS', status: 'connecting', newAttempt: true });
        clearTimeout(startingTimer);
        startingTimer = setTimeout(async () => {
            if (shuttingDown || !starting) return;
            await sendAndFlush({ type: 'CRASH', kind: 'startup', message: 'No WhatsApp connection or pairing challenge within 90 seconds.' });
            void stop(1);
        }, 90000);

        const lib = await loadBaileys();
        if (shuttingDown) return;
        const { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, isJidNewsletter, proto } = lib;

        refreshSettings();
        if (!recoveryCacheLoaded) {
            recoveryCacheLoaded = true;
            try { _recoveryCache.load(); } catch (e) { console.error('[RecoveryCache] load failed:', e.message); }
        }
        console.log(`[Worker:${userId}] Using bundled Baileys protocol version`);

        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (currentSocket) {
            const previous = currentSocket;
            currentSocket = null;
            try { previous.ev?.removeAllListeners(); } catch {}
            try { previous.ws?.removeAllListeners(); } catch {}
            try { await previous.end(undefined); } catch {}
            if (shuttingDown) return;
        }

        await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
        if (shuttingDown) return;
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        if (shuttingDown) return;

        let retired = false;
        if (state.keys?.set) {
            const saveKeys = state.keys.set.bind(state.keys);
            state.keys.set = async changes => {
                if (shuttingDown || retired) throw new Error('Account socket has stopped');
                const pending = saveKeys(changes);
                keyWrites.add(pending);
                try { return await pending; } finally { keyWrites.delete(pending); }
            };
        }

        hasSession = require('./lib/account-policy').linkedCredentials(state.creds);
        pairingReadySocket = null;
        isPairingCodeRequested = false;

        activeBrowserMode = resolveBrowserMode(userSettings);
        const browser = resolveBrowserTuple(Browsers, activeBrowserMode);
        activeBrowser = browser;
        console.log(`[Worker:${userId}] Companion identity: ${activeBrowserMode} (${Array.isArray(browser) ? browser.join('/') : 'default'})`);

        const sockOptions = {
            logger: process.env.BAILEYS_PRESENCE_DIAGNOSTICS === '1'
                ? P({ level: 'trace' }, require('./lib/presence-diagnostics')(process.stderr))
                : P({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' }, process.stderr),
            auth: state,
            agent: connectAgent,
            browser,
            mobile: false,
            markOnlineOnConnect: userSettings.presence === 'online',
            syncFullHistory: false,
            getMessage: async (key) => {
                if (!key?.id) return undefined;
                return _recoveryCache.getMessage(key.id)?.message
                    || _recoveryCache.getStatus(key.id)?.message
                    || undefined;
            },
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 60000,
            maxRetries: 5,
            qrTimeout: 120000
        };

        const sock = makeWASocket(sockOptions);
        currentSocket = sock;
        const isSocketActive = () => !shuttingDown && !retired && currentSocket === sock;
        require('./lib/creds-presence-guard')(sock, state);
        require('./lib/status-ack')(sock, console.log,
            require('./lib/status-content')(sock, lib, sockOptions.logger, console.log),
            isSocketActive);
        sock.ws.on('CB:ib,,offline_preview', (node) => {
            if (!isSocketActive()) return;
            const preview = node.content?.find?.(child => child.tag === 'offline_preview');
            console.log('[Connection] Offline queue preview:', preview?.attrs || node.attrs);
        });
        sock.ws.on('CB:ib,,offline', () => {
            if (!isSocketActive()) return;
            console.log('[Connection] Offline queue completed');
        });

        sock.ev.on('creds.update', () => {
            if (!isSocketActive()) return;
            pendingCredentialWrites = pendingCredentialWrites.then(() => saveCreds()).catch(e => {
                console.error('Failed to save credentials:', e.message);
                sendToParent({ type: 'ERROR', code: 500, message: 'Could not save WhatsApp credentials. Check disk permissions and space.' });
            });
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (!isSocketActive()) return;
            if (qr) {
                clearTimeout(startingTimer);
                startingTimer = null;
                pairingReadySocket = sock;
                if (pendingPhoneNumber && !hasSession && !sock.authState?.creds?.registered) {
                    void triggerPairingCode(sock, pendingPhoneNumber);
                } else {
                    sendToParent({ type: 'QR', qr });
                }
            } else if (connection === 'connecting') {
                sendToParent({ type: 'STATUS', status: 'connecting' });
            }

            if (connection === 'close') {
                retired = true;
                pairingReadySocket = null;
                isPairingCodeRequested = false;
                clearTimeout(startingTimer);
                startingTimer = null;
                clearTimeout(replayTimer);
                currentSocket = null;
                try { sock.ev?.removeAllListeners(); } catch {}
                try { sock.ws?.removeAllListeners(); } catch {}
                await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
                if (shuttingDown) return;
                clearPresence();
                lastChatJid = null;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = (statusCode !== DisconnectReason.loggedOut);
                const androidPairingRejected = !hasSession && isAndroidBrowser(activeBrowser)
                    && (statusCode === 516 || statusCode === DisconnectReason.loggedOut);

                sendToParent({ type: 'STATUS', status: 'offline' });
                console.log('[Connection] Closed, code ' + (statusCode || 'unknown'));

                if (androidPairingRejected) {
                    const hint = 'WhatsApp rejected Android companion pairing (common on iPhone or Business accounts). Switch Device Identity to Web (Chrome) in the dashboard and try pairing again.';
                    console.warn('[Connection]', hint);
                    sendToParent({ type: 'ERROR', code: statusCode, message: hint });
                }

                const retry = delay => {
                    if (shuttingDown) return;
                    activity.retry(statusCode, delay);
                    starting = false;
                    clearTimeout(reconnectTimer);
                    reconnectTimer = setTimeout(launch, delay);
                };

                if (statusCode === 405 || statusCode === 429) {
                    const retryAfter = lastDisconnect?.error?.output?.headers?.['retry-after'];
                    const delay = rateLimitDelay(++rateLimitAttempts, retryAfter);
                    sendToParent({
                        type: 'ERROR', code: statusCode, retryAt: Date.now() + delay,
                        message: 'WhatsApp temporarily rejected the connection. Waiting before retrying.'
                    });
                    console.log(`[Connection] Rejected (${statusCode}); retry scheduled after ${Math.ceil(delay / 1000)}s`);
                    retry(Math.min(delay, 2147483647));
                    return;
                }

                if (shouldReconnect && retryCount < MAX_RETRIES) {
                    retryCount++;
                    const base = !hasSession
                        ? Math.min(QR_RETRY_DELAY * retryCount, 60000)
                        : Math.min(BASE_DELAY * Math.pow(2, retryCount - 1), 30000);
                    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
                    console.log(`Connection lost. Reconnecting in ${delay / 1000}s (attempt ${retryCount}/${MAX_RETRIES})...`);
                    retry(delay);
                } else if (shouldReconnect) {
                    console.log(`Max retries (${MAX_RETRIES}) reached; backing off without deleting credentials.`);
                    retryCount = !hasSession ? 0 : retryCount;
                    retry(!hasSession ? 60000 : 30000);
                } else {
                    if (unlinking) return;
                    console.log('Logged out. Clearing session for fresh re-link.');
                    try {
                        for (const f of fs.readdirSync(sessionDir)) {
                            fs.rmSync(path.join(sessionDir, f), { recursive: true, force: true });
                        }
                    } catch (e) {
                        console.error('Failed to clear session:', e.message);
                    }
                    await sendAndFlush({ type: 'LOGGED_OUT' });
                    void stop(0, true);
                }
            } else if (connection === 'open') {
                await pendingCredentialWrites;
                if (currentSocket !== sock) return;
                pairingReadySocket = null;
                clearTimeout(startingTimer);
                startingTimer = null;
                starting = false;
                retryCount = 0;
                hasSession = true;
                pendingPhoneNumber = null;
                isPairingCodeRequested = false;
                rateLimitAttempts = 0;
                activity.connected();
                sendToParent({ type: 'STATUS', status: 'online' });
                console.log(`[Connection] Online at ${new Date().toISOString()}`);
                applyPresence(sock);

                if (userSettings.autostatus !== false && _recoveryCache) {
                    clearTimeout(replayTimer);
                    replayTimer = setTimeout(async () => {
                        try {
                            const now = Date.now();
                            for (const s of _recoveryCache.statusEntries()) {
                                if (currentSocket !== sock || userSettings.autostatus === false) break;
                                if (s?.key?.remoteJid === 'status@broadcast' && now - (s.ts || 0) <= 24 * 60 * 60 * 1000) {
                                    await markViewed(sock, s).catch(() => {});
                                }
                            }
                        } catch (e) {
                            console.error('[Status] Cache replay error:', e.message);
                        }
                    }, 3000);
                }

                try {
                    const selfJid = state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
                    if (state.creds?.me?.id) _ownerJid = jidNormalizedUser(state.creds.me.id);
                    sendToParent({
                        type: 'ACCOUNT_INFO',
                        phone: selfJid ? selfJid.split('@')[0] : (sock.user?.id ? jidNormalizedUser(sock.user.id).split('@')[0] : null),
                        name: state.creds?.me?.name || sock.user?.name || null
                    });
                    if (selfJid) {
                        let ppUrl = null;
                        try { ppUrl = await sock.profilePictureUrl(selfJid, 'image'); }
                        catch { try { ppUrl = await sock.profilePictureUrl(selfJid, 'preview'); } catch {} }
                        if (!ppUrl && state.creds?.me?.lid) {
                            try { ppUrl = await sock.profilePictureUrl(jidNormalizedUser(state.creds.me.lid), 'preview'); } catch {}
                        }
                        if (ppUrl && currentSocket === sock && !shuttingDown) {
                            sendToParent({ type: 'PP_URL', url: ppUrl });
                        }
                    }
                } catch (e) {
                    console.warn('[Worker] Profile picture fetch error:', e.message);
                }
            }
        });

        const chatTails = new Map();
        let actionTail = Promise.resolve();
        let commandsPending = 0;

        sock.ev.on('messages.update', updates => {
            if (shuttingDown || sock !== currentSocket || !Array.isArray(updates)) return;
            activity.receiptsUpdated(updates);
            for (const { key, update } of updates) {
                const edit = extractEditPayload({ key, update });
                if (edit) {
                    void handleAntiEdit({
                        sock, edit, state, userSettings, ownerJid: _ownerJid, jidNormalizedUser,
                        msgStore: _msgStoreFacade, recoveryCache: _recoveryCache,
                        editedAlerts: _editedAlerts, resolveAuthorJid, log: console
                    }).catch(e => console.error('[Anti-Edit] Update error:', e.message));
                    continue;
                }
                if (update?.message && key?.id && key.remoteJid && key.remoteJid !== 'status@broadcast' &&
                    !update.message.protocolMessage && !update.message.reactionMessage) {
                    const unwrapped = unwrapContent(update.message);
                    if (unwrapped && Object.keys(unwrapped).length) {
                        _recoveryCache.putMessage(key.id, unwrapped, key);
                    }
                }
            }
            if (!notificationReceipts.size) return;
            const status = proto.WebMessageInfo.Status;
            for (const { key, update } of updates) {
                if (!key?.fromMe) continue;
                const pending = notificationReceipts.get(key.id);
                if (!pending) continue;
                if (pending.expires <= Date.now() || update?.status === status.ERROR) {
                    notificationReceipts.delete(key.id);
                } else if ([status.DELIVERY_ACK, status.READ, status.PLAYED].includes(update?.status)) {
                    notificationReceipts.delete(key.id);
                    sendToParent({ type: 'NOTIFICATION_DELIVERED', notificationId: pending.id });
                }
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type } = {}) => {
            if (shuttingDown || currentSocket !== sock || !Array.isArray(messages)) return;
            messages = messages.filter(m => typeof m?.key?.remoteJid === 'string' && m.key.remoteJid);
            try {
                const healCheck = (m) => {
                    const stubParams = Array.isArray(m.messageStubParameters) ? m.messageStubParameters : [];
                    return m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT
                        && stubParams.some(p => /No matching sessions|Bad MAC/i.test(p));
                };
                for (const m of messages) {
                    if (m.key?.remoteJid === 'status@broadcast' && !m.message) {
                        console.warn('[Status] Undecoded delivery:', { id: m.key.id, type, stubType: m.messageStubType, reason: m.messageStubParameters });
                    }
                    if (!healCheck(m) || !m.key.remoteJid || m.key.remoteJid.endsWith('@g.us') || m.key.remoteJid === 'status@broadcast') continue;
                    const healJid = require('./lib/session-heal')(m.key);
                    if (!healJid || healedSessions.has(healJid)) continue;
                    healedSessions.add(healJid);
                    if (healedSessions.size > 500) healedSessions.delete(healedSessions.values().next().value);
                    try {
                        const sessionId = sock.signalRepository.jidToSignalProtocolAddress(healJid);
                        await state.keys.set({ session: { [sessionId]: null } });
                        console.log(`[SessionHeal] Deleted stale Signal session for ${healJid} (Bad MAC).`);
                    } catch (e) {
                        healedSessions.delete(healJid);
                        console.error('[SessionHeal] Failed:', e.message);
                    }
                }

                if (type === 'prepend' || type === 'replace') return;
                if (type === 'append') {
                    messages = filterAppendBatch(messages, userSettings.commandPrefix);
                    if (!messages.length) return;
                }

                const batchState = { delayDone: false, aiTail: Promise.resolve(), jobs: new Set() };
                for (const m of messages) {
                    try {
                        if (!isSocketActive() || !m.key) continue;
                        const jid = m.key.remoteJid;
                        if (!jid) continue;
                        const msgParticipant = m.key.participant;
                        if (isJidNewsletter(jid) || (msgParticipant && isJidNewsletter(msgParticipant))) continue;

                        const rawMessage = m.message || null;
                        if (rawMessage) m.message = unwrapContent(rawMessage);

                        await handleAntiViewOnce({
                            sock, m, jid, rawMessage, state, userSettings,
                            ownerJid: _ownerJid, jidNormalizedUser, resolveAuthorJid,
                            acceptAntiVV, acceptAntiVVNotice, loadBaileys, log: console
                        });

                        if (!m.message) continue;

                        if (!jid.endsWith('@g.us') && jid !== 'status@broadcast' && !m.key.fromMe) {
                            lastChatJid = jid;
                            if (pokeTimer) clearTimeout(pokeTimer);
                            pokeTimer = setTimeout(() => {
                                pokeTimer = null;
                                if (currentSocket) pokePresence(currentSocket);
                            }, 3000);
                            if (pokeTimer.unref) pokeTimer.unref();
                        }

                        const isRevokeMsg = !!(m.message?.protocolMessage && (m.message.protocolMessage.type === 0 || m.message.protocolMessage.type === 'REVOKE'));
                        const editPayload = extractEditPayload({ key: m.key, rawMessage, message: m.message });
                        const isEditMsg = Boolean(editPayload);
                        const isReactionMsg = !!m.message?.reactionMessage;

                        if (jid === 'status@broadcast') {
                            if (!isRevokeMsg && !isEditMsg && !isReactionMsg) {
                                console.log(`[Status] Stanza received from ${(m.key.participant || 'unknown').split('@')[0]} (id: ${m.key.id}${m.key.fromMe ? ', own' : ''})`);
                                _recoveryCache.putStatus(m.key.id, m.message, m.key, m.messageTimestamp);
                            }
                        } else if (!isRevokeMsg && !isEditMsg && !isReactionMsg) {
                            const isIncomingViewOnce = Boolean(
                                m.key.isViewOnce === true ||
                                findViewOnce(rawMessage) ||
                                m.message?.imageMessage?.viewOnce || m.message?.videoMessage?.viewOnce ||
                                m.message?.ptvMessage?.viewOnce || m.message?.audioMessage?.viewOnce
                            );
                            if (!m.key.fromMe || isIncomingViewOnce) {
                                const cachedMsg = rawMessage?.messageContextInfo && !m.message.messageContextInfo
                                    ? { ...m.message, messageContextInfo: rawMessage.messageContextInfo }
                                    : m.message;
                                const keyToCache = isIncomingViewOnce && !m.key.isViewOnce ? { ...m.key, isViewOnce: true } : m.key;
                                _recoveryCache.putMessage(m.key.id, cachedMsg, keyToCache);
                            }
                        }

                        const msgType = Object.keys(m.message)[0];
                        if (!msgType) continue;

                        if (isRevokeMsg) {
                            await handleAntiDelete({
                                sock, m, jid, state, userSettings, ownerJid: _ownerJid, jidNormalizedUser,
                                statusStore: _statusStoreFacade, msgStore: _msgStoreFacade,
                                revokedIds: _revokedIds, alertedStatus: _alertedStatus, statusAlertTtl: STATUS_ALERT_TTL,
                                resolveAuthorJid, prepareRecoveredContent: recoverContent, copyNForward, log: console
                            });
                            continue;
                        }

                        if (isEditMsg) {
                            await handleAntiEdit({
                                sock, edit: editPayload, state, userSettings, ownerJid: _ownerJid, jidNormalizedUser,
                                msgStore: _msgStoreFacade, recoveryCache: _recoveryCache,
                                editedAlerts: _editedAlerts, resolveAuthorJid, log: console
                            });
                            continue;
                        }

                        if (await handleAntiLink({
                            sock, m, jid, state, userSettings, jidNormalizedUser,
                            resolveAuthorJid, antilinkWarns, log: console
                        })) continue;

                        if (jid === 'status@broadcast') {
                            await handleStatusAutomation({
                                sock, m, Baileys: lib, state, userSettings, ownerJid: _ownerJid, jidNormalizedUser,
                                resolveAuthorJid, markViewed, reactedStatus: _reactedStatus, statusReactTtl: STATUS_REACT_TTL,
                                reactThrottle, isSocketActive, log: console
                            });
                            continue;
                        }

                        // Bot commands (plus silent single-emoji owner reply to view-once -> vv2)
                        {
                            const { text: cmdText, context } = commandContent(m.message);
                            let parsed = parseCommand(cmdText, userSettings.commandPrefix);
                            const hasPrefix = hasCommandPrefix(cmdText, userSettings.commandPrefix);
                            if (!parsed && !hasPrefix && m.key.fromMe === true && isSingleEmoji(cmdText) && (context.stanzaId || context.quotedMessage)) {
                                const cached = context.stanzaId ? _msgStoreFacade.get(context.stanzaId) : null;
                                const sameChat = cached?.key?.id === context.stanzaId &&
                                    (cached.key.remoteJid === jid || (m.key.remoteJidAlt && cached.key.remoteJid === m.key.remoteJidAlt && !jid.endsWith('@g.us')));
                                if (isViewOnceTarget(context.quotedMessage, sameChat ? cached : null)) {
                                    parsed = { cmd: 'vv2', parts: [], bodyClean: 'vv2', prefix: userSettings.commandPrefix || '.' };
                                }
                            }
                            if (parsed || hasPrefix) {
                                const entry = resolveCommand(parsed, context, userSettings.commandPrefix);
                                if (!entry) continue;
                                const hasAdmins = Array.isArray(userSettings.admins) && userSettings.admins.length > 0;
                                if (!m.key.fromMe && (
                                    entry.access === 'owner' ||
                                    !['private', 'public'].includes(userSettings.mode) ||
                                    (userSettings.mode === 'private' && !hasAdmins) ||
                                    (entry.access === 'admin' && !hasAdmins)
                                )) continue;
                                if (!acceptCommand(m.key)) continue;
                                activity.received();
                                if (commandsPending >= 8 && batchState.jobs.size) await Promise.race(batchState.jobs);
                                if (commandsPending >= 8) {
                                    activity.failed();
                                    if (m.key.fromMe) await sock.sendMessage(jid, commandContentStyle({ text: 'Please try again shortly.' }, 'Queue busy', '⏳'), { quoted: m });
                                    continue;
                                }
                                commandsPending++;
                                const independent = entry.independent || entry.group;
                                const previous = chatTails.get(jid);
                                const ready = independent ? Promise.resolve(previous) : Promise.all([previous, actionTail]);
                                const job = ready.then(() => {
                                    if (!isSocketActive()) return activity.failed();
                                    return activity.run(sock, lib, (tracked, fail) =>
                                        handleOwnerCommand(tracked, cmdText, m, jid, fail));
                                });
                                const tail = job.catch(err => console.error('[Command] Handler failed:', err.name)).finally(() => {
                                    commandsPending--;
                                    batchState.jobs.delete(tail);
                                    if (chatTails.get(jid) === tail) chatTails.delete(jid);
                                });
                                chatTails.set(jid, tail);
                                batchState.jobs.add(tail);
                                if (!independent) {
                                    actionTail = tail;
                                    await tail;
                                }
                                continue;
                            }
                        }

                        await handleAutoReply({
                            sock, m, jid, type, rawMessage, Baileys: lib, state, userSettings,
                            jidNormalizedUser, resolveAuthorJid, loadBaileys, ai,
                            acceptAI, aiReplyCooldown, aiRepliesInFlight, maxAiInFlight: MAX_AI_IN_FLIGHT,
                            aiReplyCooldownMs: AI_REPLY_COOLDOWN_MS, batchState, isSocketActive, log: console
                        });
                    } catch (err) {
                        console.error('[Msg] Error:', err.message);
                    }
                }
                await Promise.all(batchState.jobs);
            } catch (err) {
                console.error('[Upsert] Unhandled error:', err.message);
            }
        });

        sock.ev.on('messaging-history.set', ({ messages: histMsgs }) =>
            handleStatusHistorySync({ histMsgs, sock, userSettings, recoveryCache: _recoveryCache, markViewed, isSocketActive })
        );

        sock.ev.on('call', async (calls) => {
            if (userSettings.anticall !== true) return;
            const { samePhone } = require('./lib/command-access');
            for (const call of calls) {
                if (call.status !== 'offer' || call.fromMe || call.offline) continue;
                try {
                    const source = call.callerJid || call.from;
                    const caller = call.callerPn || (source?.endsWith('@lid')
                        ? await resolveAuthorJid(sock, { remoteJid: source }) : source);
                    if (!isSocketActive() || userSettings.anticall !== true) return;
                    const adminList = Array.isArray(userSettings.admins) ? userSettings.admins : [];
                    if (adminList.some(n => samePhone(n, caller))) {
                        console.log(`[AntiCall] Allowing call from whitelisted admin ${caller}`);
                        continue;
                    }
                    await sock.rejectCall(call.id, call.from);
                    console.log(`[AntiCall] Rejected call from ${caller}${call.isGroup ? ' (group)' : ''}`);
                } catch (e) {
                    console.error('[AntiCall] Reject error:', e.message);
                }
            }
        });
    }

    function launch() {
        start().catch(async err => {
            if (shuttingDown) return;
            await sendAndFlush({ type: 'CRASH', kind: 'startup', message: err.message });
            void stop(1);
        });
    }

    let stopping;
    function stop(code = 0, discard = false) {
        if (!stopping) stopping = shutdown(discard).then(() => exit(code), () => exit(1));
        return stopping;
    }

    async function shutdown(discard) {
        shuttingDown = true;
        clearTimeout(startingTimer);
        clearTimeout(reconnectTimer);
        clearTimeout(replayTimer);
        clearInterval(cleanupTimer);
        clearInterval(cachePurgeTimer);
        clearPresence();
        activity.close();
        ai.close();
        for (const request of settingsRequests.values()) {
            clearTimeout(request.timer);
            request.resolve(false);
        }
        settingsRequests.clear();
        _recoveryCache.close({ discard });
        const sock = currentSocket;
        currentSocket = pairingReadySocket = null;
        try { sock?.ev?.removeAllListeners(); } catch {}
        try { sock?.ws?.removeAllListeners(); } catch {}
        try {
            if (sock?.end) await sock.end(undefined);
            else await sock?.ws?.close();
        } catch {}
        connectAgent.destroy?.();
        await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
    }

    if (process.env.AV_NO_AUTOSTART !== '1') launch();
    return { receive, stop };
}

function runWorker(loadLibrary) {
    if (process.env.AV_MANAGED_WORKER !== '1' || !process.send) return bootWorker(loadLibrary);
    const timeout = setTimeout(() => process.exit(1), 10000);
    process.once('message', msg => {
        clearTimeout(timeout);
        if (msg?.type !== 'INIT' || !msg.settings || typeof msg.settings !== 'object') process.exit(1);
        bootWorker(loadLibrary, msg.settings);
    });
}

function bootWorker(loadLibrary, initialSettings) {
    require('./lib/session-log-guard')(globalThis.console);
    const send = (msg, cb) => {
        if (process.connected) process.send(msg, cb || (() => {}));
        else cb?.(new Error('Manager disconnected'));
    };
    const account = createAccount({
        userId: process.argv[2], phone: process.argv[3], loadLibrary, initialSettings,
        send, exit: code => process.exit(code)
    });
    process.on('message', account.receive);
    for (const event of ['SIGINT', 'SIGTERM', 'disconnect']) process.on(event, () => account.stop());

    let lastCpu = process.cpuUsage();
    let lastAt = process.hrtime.bigint();
    function publishMetrics() {
        const now = process.hrtime.bigint();
        const cpu = process.cpuUsage();
        const elapsed = Number(now - lastAt) / 1000;
        const used = cpu.user - lastCpu.user + cpu.system - lastCpu.system;
        lastAt = now;
        lastCpu = cpu;
        const mem = process.memoryUsage();
        send({
            type: 'METRICS', rss: mem.rss / 1048576, heapUsed: mem.heapUsed / 1048576,
            cpuPercent: elapsed > 0 ? used * 100 / elapsed : 0
        });
    }
    setInterval(publishMetrics, 30000).unref();
    publishMetrics();
}

module.exports = createAccount;
module.exports.runWorker = runWorker;
module.exports.bootWorker = bootWorker;
if (require.main === module) runWorker();
