'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const axios = require('axios');
const { validPrefix, parseEmojis } = require('./command-parser');
const { FEATURES, linkedCredentials, expiryReminder, restrict } = require('./account-policy');
const { DEFAULT_REACTIONS, workerSettingsPayload } = require('./worker-settings');
const { getGroqStatus } = require('./groqAI');
const { PAIRING_TTL_MS, normalizePhone, freshPairing, freshQr, reuseQrAttempt, rentalExpired, sessionStatus } = require('./pairing-state');

const noopHub = { notifyUser() {}, notifyAdmins() {}, notifyAll() {}, disconnectUser() {}, disconnectSession() {}, subscribe() { return false; }, closeAll() {} };

module.exports = function registerCompatApi(app, deps) {
    const {
        SESSION_BASE,
        loadDB,
        readDB,
        dbTransaction,
        instances,
        lastPairingCodeCache,
        getMaxInstances,
        clearPendingRestart,
        replacingWorkers,
        startUserBot,
        stopUserBot,
        writeLimiter,
        statusLimiter = (req, res, next) => next(),
        requireUser,
        requireAdmin,
        sessionContext,
        ah,
        auditLog,
        eventHub = noopHub,
        saveUserSettings,
        readAnnouncement,
        setAnnouncement,
        isValidUsername,
        config,
    } = deps;

    app.get('/api/events', statusLimiter, requireUser, (req, res) => {
        const expectedCtx = typeof req.query?.context === 'string' ? req.query.context : '';
        if (expectedCtx && typeof sessionContext === 'function' && expectedCtx !== sessionContext(req)) {
            return res.status(401).json({ error: 'Your session changed. Reload this page.' });
        }
        const username = req.session.user.username;
        const row = readDB()[username];
        if (!row || row.suspended) return res.status(401).json({ error: 'Not authenticated.' });
        const ok = eventHub.subscribe(req, res, {
            username,
            sessionId: req.sessionID,
            isAdmin: !!row.isAdmin
        });
        if (!ok) return res.status(503).json({ error: 'Too many active live streams.' });
    });

    function readAppSettings() {
        const file = path.join(SESSION_BASE, 'app_settings.json');
        try {
            const j = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Invalid settings or notification data');
            return j;
        } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    }

    function contactNumber(settings) {
        const value = settings.adminWhatsApp ?? settings.admin_whatsapp ?? process.env.ADMIN_WHATSAPP ?? process.env.ADMIN_CONTACT ?? '';
        return String(value).replace(/[^0-9]/g, '');
    }

    function writeAppSettings(patch) {
        const file = path.join(SESSION_BASE, 'app_settings.json');
        const cur = readAppSettings();
        const next = { ...cur, ...patch };
        const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
        fs.renameSync(tmp, file);
        return next;
    }

    function notificationsPath() { return path.join(SESSION_BASE, 'notifications.json'); }
    function notifReadsPath() { return path.join(SESSION_BASE, 'notification_reads.json'); }

    function loadNotificationsStore() {
        try {
            const j = JSON.parse(fs.readFileSync(notificationsPath(), 'utf8'));
            if (!Array.isArray(j)) throw new Error('Invalid notification store');
            return j;
        } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    }

    function saveNotificationsStore(list) {
        const file = notificationsPath();
        const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
        fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
        fs.renameSync(tmp, file);
    }

    function loadNotifReads() {
        try {
            const j = JSON.parse(fs.readFileSync(notifReadsPath(), 'utf8'));
            if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Invalid settings or notification data');
            return j;
        } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    }

    function saveNotifReads(obj) {
        const file = notifReadsPath();
        const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
        fs.renameSync(tmp, file);
    }

    function splitEmojis(value) {
        if (Array.isArray(value)) return value.filter(e => typeof e === 'string' && e.trim()).slice(0, 10);
        if (typeof value !== 'string' || !value.trim()) return [];
        return value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean).slice(0, 10);
    }

    function normalizePresence(p) {
        const v = String(p || 'auto').toLowerCase();
        if (v === 'off') return 'off';
        if (v === 'online' || v === 'available') return 'online';
        if (v === 'typing' || v === 'composing') return 'typing';
        if (v === 'recording') return 'recording';
        return 'auto';
    }

    function settingsToV2(row) {
        row = row || {};
        const autoreply = !!row.autoreply;
        const statusReactionArr = splitEmojis(row.reactEmojis);
        const presenceV2 = normalizePresence(row.presence);
        const recoverDeleted = (row.antideleteMsg ?? row.antidelete) !== false;
        const recoverDeletedStatus = (row.antideleteStatus ?? row.antidelete) !== false;
        return {
            recoverDeleted,
            recoverDeletedStatus,
            recoverDeletedMedia: recoverDeleted || recoverDeletedStatus,
            antiEdit: row.antiedit !== false,
            antiViewOnce: row.antivv !== false,
            antiViewOnceDm: row.antivvDm !== false,
            antiViewOnceGroups: row.antivvGroups !== false,
            anticall: !!row.anticall,
            chatAI: autoreply,
            autoReply: autoreply,
            voiceNotes: !!row.voiceNotes,
            imageAI: row.imageAI === true, voiceReplies: row.voiceReplies === true,
            presence: presenceV2,
            ghostMode: presenceV2 === 'off',
            autoStatusView: row.autostatus !== false,
            statusReact: row.statusReact !== false,
            statusReaction: statusReactionArr.length ? statusReactionArr : DEFAULT_REACTIONS,
            antiTagStatus: !!row.antiTagStatus,
            groupChatAI: row.groupChatAI !== undefined ? !!row.groupChatAI : false,
            groupAdminTools: !!row.groupAdmin,
            antiLink: !!row.groupAdmin && !!row.antilink,
            mode: require('./command-access').accessMode(row),
            browserMode: row.browserMode === 'web' ? 'web' : 'android',
            commandPrefix: row.commandPrefix || '.',
            aiSystemPrompt: String(row.botInstructions || row.persona || ''),
            allow: Array.isArray(row.allow) ? row.allow : [],
            block: Array.isArray(row.block) ? row.block : [],
            admins: Array.isArray(row.admins) ? row.admins : [],
        };
    }

    function savedLink(username) {
        try {
            const file = path.join(SESSION_BASE, username, 'creds.json');
            if (!fs.existsSync(file)) return 'none';
            return linkedCredentials(JSON.parse(fs.readFileSync(file, 'utf8'))) ? 'saved' : 'incomplete';
        } catch { return 'incomplete'; }
    }

    function sessionPayload(req) {
        const username = req.session.user && req.session.user.username;
        const db = readDB();
        const row = db[username] || {};
        const now = Date.now();
        const expired = rentalExpired(row, now);
        const inst = expired ? null : instances.get(username);
        const pairing = freshPairing(inst, lastPairingCodeCache.get(username), now);
        const status = sessionStatus(inst, row, null, pairing, now);
        const linkState = status === 'connected' ? 'online' : status === 'logged-out' ? 'incomplete' : savedLink(username);
        const qrAvailable = status === 'qr';
        let linkedAccount = null;
        if (status === 'connected') {
            let ppUrl = inst && inst.ppUrl ? inst.ppUrl : null;
            if (!ppUrl) {
                try {
                    const avatarFile = path.join(SESSION_BASE, username, 'avatar.url');
                    if (fs.existsSync(avatarFile)) ppUrl = fs.readFileSync(avatarFile, 'utf8').trim();
                } catch (e) {}
            }
            linkedAccount = {
                name: (inst && inst.accountName) || row.botName || 'WhatsApp account',
                phoneNumber: (inst && inst.phone) || row.phoneNumber || null,
                profilePictureUrl: ppUrl,
            };
        }
        const rentalDays = row.rentalDays || null;
        const rentalExpiresAt = row.rentalExpiresAt ? new Date(row.rentalExpiresAt).toISOString() : null;
        const rentalDaysLeft = row.rentalExpiresAt ? Math.max(0, Math.ceil((row.rentalExpiresAt - Date.now()) / (24 * 3600 * 1000))) : null;

        return {
            userId: username,
            displayName: row.displayName || '',
            createdAt: row.createdAt || null,
            loginAt: req.session.user.loginAt || null,
            linkState,
            hasLink: linkState === 'online' || linkState === 'saved',
            blockedFeatures: row.blockedFeatures || [],
            isAdmin: !!row.isAdmin,
            enabled: !expired && !!row.running,
            status,
            qr: qrAvailable ? '/api/session/qr' : null,
            qrRevision: qrAvailable ? inst.qrRevision : null,
            connectionMethod: inst ? (inst.phoneNumber ? 'pairing' : 'qr') : null,
            connectionStartedAt: inst?.connectionStartedAt || null,
            pairingCode: pairing?.code || null,
            pairingExpiresAt: pairing ? pairing.ts + PAIRING_TTL_MS : null,
            error: status === 'error' ? (inst?.errorMsg || 'Connection failed. Try again.') : null,
            retryAt: inst?.retryAt > Date.now() ? inst.retryAt : null,
            activity: !expired && inst ? {
                ...require('./command-activity').snapshot(inst.activity),
                memoryMb: inst.metrics ? Math.round(inst.metrics.rss) : null,
                reportedAt: inst.metrics?.at || null
            } : null,
            linkedAccount,
            settings: settingsToV2(row),
            updatedAt: row.updatedAt || null,
            rentalDays,
            rentalExpiresAt,
            rentalExpired: expired,
            rentalDaysLeft,
        };
    }

    // Public settings (contact link on login/register pages)
    app.get('/api/public-settings', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const adminWhatsApp = contactNumber(readAppSettings());
        res.json({ ok: true, adminWhatsApp: adminWhatsApp || null });
    });

    // Session status for SPA
    app.get('/api/session', requireUser, (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(sessionPayload(req));
    });

    // Avatar proxy (same-origin streaming so browser never blocks on external CDN / CSP)
    app.get('/api/session/avatar', statusLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const row = readDB()[username];
        if (!row || rentalExpired(row)) return res.status(404).json({ error: 'No profile picture available.' });
        const inst = instances.get(username);
        let ppUrl = inst && inst.ppUrl;
        if (!ppUrl) {
            try {
                const avatarFile = path.join(SESSION_BASE, username, 'avatar.url');
                if (fs.existsSync(avatarFile)) ppUrl = fs.readFileSync(avatarFile, 'utf8').trim();
            } catch (e) {}
        }
        if (!ppUrl) return res.status(404).json({ error: 'No profile picture available.' });

        try {
            const url = new URL(ppUrl);
            if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)(whatsapp\.net|fbcdn\.net)$/.test(url.hostname)) {
                return res.status(404).json({ error: 'Invalid avatar source.' });
            }
            const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
            const resp = await axios.get(url.href, {
                maxRedirects: 0,
                responseType: 'stream',
                timeout: 8000,
                maxContentLength: MAX_AVATAR_BYTES,
                headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AutoViewer/1.0)' }
            });
            const rawCt = String(resp.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            const safeCt = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(rawCt) ? rawCt : 'image/jpeg';
            res.set('Content-Type', safeCt);
            res.set('Cache-Control', 'private, no-store');
            let bytes = 0;
            const abortUpstream = () => { try { resp.data.destroy(); } catch {} };
            req.on('close', abortUpstream);
            resp.data.on('data', (chunk) => {
                bytes += chunk.length;
                if (bytes > MAX_AVATAR_BYTES) {
                    abortUpstream();
                    res.destroy();
                }
            });
            resp.data.on('error', () => res.destroy());
            resp.data.pipe(res);
        } catch (e) {
            if (!res.headersSent) res.status(502).json({ error: 'Failed to fetch avatar from WhatsApp CDN.' });
        }
    }));

    // QR image data URL
    app.get('/api/session/qr', requireUser, ah(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const username = req.session.user.username;
        const inst = instances.get(username);
        if (rentalExpired(readDB()[username]) || !freshQr(inst)) {
            return res.status(404).json({ error: 'No QR code is currently available.' });
        }
        if (inst.qrDataUrl) return res.json({ dataUrl: inst.qrDataUrl, revision: inst.qrRevision });
        const qr = inst.qr, revision = inst.qrRevision;
        try {
            const url = await (inst.qrRenderPromise || QRCode.toDataURL(qr, { width: 560, margin: 4, errorCorrectionLevel: 'H' }));
            if (instances.get(username) === inst && inst.qr === qr && inst.qrRevision === revision && freshQr(inst) && !rentalExpired(readDB()[username])) {
                inst.qrDataUrl = url;
                return res.json({ dataUrl: url, revision });
            }
        } catch (err) {
            console.error('[Manager] QR image generation failed:', err.message);
            return res.status(503).json({ error: 'QR image could not be generated. Try again.' });
        }
        return res.status(404).json({ error: 'No QR code is currently available.' });
    }));

    // Connect (QR or Pairing Code flow)
    app.post('/api/session/connect', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        if (replacingWorkers.has(username)) return res.status(409).json({error:'Worker is changing state. Try again.'});
        const userRow = readDB()[username];
        if (!userRow) return res.status(401).json({ error: 'Not authenticated.' });
        if (rentalExpired(userRow)) {
            return res.status(403).json({ error: 'Rental expired. Please contact the administrator to renew access.' });
        }
        let phone;
        try { phone = normalizePhone(req.body?.phoneNumber); }
        catch (e) { return res.status(400).json({ error: e.message }); }
        if (instances.size >= getMaxInstances() && !instances.has(username)) {
            return res.status(503).json({ error: `Max capacity (${getMaxInstances()} bots) reached.` });
        }
        const refreshQr = !phone && req.body?.refreshQr === true;
        const inst = instances.get(username);
        if (inst?.retryAt > Date.now()) {
            const seconds = Math.ceil((inst.retryAt - Date.now()) / 1000);
            res.set('Retry-After', String(seconds));
            return res.status(429).json({ error: 'WhatsApp connection is cooling down. Automatic retry is scheduled.', retryAt: inst.retryAt });
        }
        if (inst?.stopRequested || inst?.status === 'stopping') {
            return res.status(409).json({ error: 'The previous connection is still stopping.' });
        }
        if (inst && inst.status === 'online') {
            return res.status(409).json({ error: 'This account is already connected. Disconnect it first.' });
        }

        if (!phone && reuseQrAttempt(inst) && !(refreshQr && freshQr(inst))) return res.status(202).json({ status: freshQr(inst) ? 'qr' : 'connecting', mode: 'qr' });
        const pairing = freshPairing(inst, lastPairingCodeCache?.get(username));
        if (phone && inst?.phoneNumber === phone && (pairing || (['starting', 'connecting', 'pairing'].includes(inst.status) && Date.now() - inst.pairingStartedAt < PAIRING_TTL_MS))) {
            return res.status(202).json({ status: 'pairing', mode: 'pairing' });
        }
        const saved = await dbTransaction((db) => {
            if (!Object.hasOwn(db, username) || db[username].suspended || (db[username].createdAt || 0) !== req.session.user.createdAt) throw new Error('Account changed');
            db[username].running = true;
            db[username].updatedAt = Date.now();
        });
        if (!saved) return res.status(503).json({ error: 'Could not save connection state. Try again.' });
        clearPendingRestart(username);
        const latest = instances.get(username);
        if (latest?.status === 'online') return res.status(409).json({ error: 'This account is already connected.' });
        if (!phone && reuseQrAttempt(latest) && !(refreshQr && freshQr(latest))) return res.status(202).json({ status: freshQr(latest) ? 'qr' : 'connecting', mode: 'qr' });
        if (phone && latest?.phoneNumber === phone && (freshPairing(latest, lastPairingCodeCache?.get(username)) || (['starting', 'connecting', 'pairing'].includes(latest.status) && Date.now() - latest.pairingStartedAt < PAIRING_TTL_MS))) {
            return res.status(202).json({ status: 'pairing', mode: 'pairing' });
        }
        // A new attempt gets a fresh socket; valid linked credentials are kept.
        const rollbackStart = () => dbTransaction(db => {
            if (Object.hasOwn(db, username) && (db[username].createdAt || 0) === req.session.user.createdAt &&
                !instances.has(username) && !replacingWorkers.has(username)) {
                db[username].running = false;
            }
        });
        let started;
        try { started = await startUserBot(username, false, !!latest, phone); }
        catch (err) {
            if (!instances.has(username) && !replacingWorkers.has(username)) await rollbackStart();
            throw err;
        }
        if (started === 'busy' || started === 'capacity') {
            if (!instances.has(username) && !replacingWorkers.has(username)) await rollbackStart();
            return res.status(started === 'busy' ? 409 : 503).json({ error: 'Cannot start bot right now. Try again.' });
        }
        eventHub.notifyUser(username, 'session', { reason: 'connect' });
        eventHub.notifyAdmins('admin', { reason: 'connect', username });
        res.status(202).json({ status: phone ? 'pairing' : 'connecting', mode: phone ? 'pairing' : 'qr' });
    }));

    // Disconnect
    app.post('/api/session/disconnect', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const saved = await dbTransaction(db => {
            if (!Object.hasOwn(db, username) || db[username].suspended || (db[username].createdAt || 0) !== req.session.user.createdAt) throw new Error('Account changed');
            db[username].running = false;
            db[username].updatedAt = Date.now();
        });
        if (!saved) return res.status(500).json({ error: 'Could not save the account state. Try again.' });
        await stopUserBot(username);
        eventHub.notifyUser(username, 'session', { reason: 'disconnect' });
        eventHub.notifyAdmins('admin', { reason: 'disconnect', username });
        res.json({ ok: true, status: 'disconnected' });
    }));

    // Settings (v2 PATCH)
    app.patch('/api/settings', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const body = req.body || {};
        if (!Object.keys(body).length) return res.status(400).json({ error: 'Provide at least one setting.' });
        const allowed = new Set([
            'autoStatusView', 'ghostMode', 'statusReact', 'statusReaction',
            'recoverDeleted', 'recoverDeletedStatus', 'recoverDeletedMedia', 'antiEdit',
            'chatAI', 'autoReply', 'groupChatAI', 'groupAdminTools', 'antiLink',
            'voiceNotes', 'imageAI', 'voiceReplies', 'presence', 'antiTagStatus',
            'antiViewOnce', 'antiViewOnceDm', 'antiViewOnceGroups', 'anticall',
            'mode', 'browserMode', 'commandPrefix', 'aiSystemPrompt'
        ]);
        for (const k of Object.keys(body)) {
            if (!allowed.has(k)) return res.status(400).json({ error: `Unknown setting: ${k}` });
        }
        const nonBoolean = new Set(['statusReaction', 'mode', 'browserMode', 'commandPrefix', 'presence', 'aiSystemPrompt']);
        if (Array.isArray(body) || Object.entries(body).some(([k, v]) => !nonBoolean.has(k) && typeof v !== 'boolean')) {
            return res.status(400).json({ error: 'Feature switches must be true or false.' });
        }
        if ('commandPrefix' in body && !validPrefix(body.commandPrefix)) return res.status(400).json({ error: 'Use 1–3 punctuation marks for the command prefix.' });
        if ('presence' in body && !['auto','off','online','typing','recording','none','available','composing'].includes(body.presence)) return res.status(400).json({ error: 'Invalid presence.' });
        if ('browserMode' in body && !['android', 'web'].includes(body.browserMode)) return res.status(400).json({ error: 'Choose android or web device identity.' });
        if ('aiSystemPrompt' in body && typeof body.aiSystemPrompt !== 'string') return res.status(400).json({ error: 'Instructions must be text.' });
        let reactions;
        if ('statusReaction' in body) {
            const input = body.statusReaction;
            const value = Array.isArray(input) && input.every(e => typeof e === 'string') ? input.join(' ') : input;
            if (typeof value !== 'string' || value.length > 500) return res.status(400).json({ error: 'Invalid reactions.' });
            if (value.trim()) {
                reactions = parseEmojis(value);
                if (!reactions) return res.status(400).json({ error: 'Choose up to 10 emojis.' });
            }
        }
        if (body.mode !== undefined && !['public', 'private', 'self'].includes(body.mode)) return res.status(400).json({ error: 'Choose self, private or public mode.' });

        if ('chatAI' in body && 'autoReply' in body && body.chatAI !== body.autoReply) {
            return res.status(400).json({ error: 'Conflicting auto-reply settings.' });
        }
        const wantsChat = body.chatAI ?? body.autoReply;
        if (wantsChat && !getGroqStatus().configured) {
            return res.status(400).json({ error: 'ChatAI requires the server Groq API key to be configured.' });
        }
        const saved = await saveUserSettings(req.session.user, (db) => {
            const u = db[username];
            // Older clients send one switch. Explicit per-source values win.
            if ('recoverDeletedMedia' in body || 'recoverDeleted' in body)
                u.antideleteMsg = body.recoverDeleted ?? body.recoverDeletedMedia;
            if ('recoverDeletedMedia' in body || 'recoverDeletedStatus' in body)
                u.antideleteStatus = body.recoverDeletedStatus ?? body.recoverDeletedMedia;
            if ('antiEdit' in body) u.antiedit = !!body.antiEdit;
            if ('antiViewOnce' in body) u.antivv = !!body.antiViewOnce;
            if ('antiViewOnceDm' in body) u.antivvDm = !!body.antiViewOnceDm;
            if ('antiViewOnceGroups' in body) u.antivvGroups = !!body.antiViewOnceGroups;
            if ('anticall' in body) u.anticall = !!body.anticall;
            if ('autoStatusView' in body) u.autostatus = !!body.autoStatusView;
            if ('statusReact' in body) u.statusReact = !!body.statusReact;
            if (reactions) u.reactEmojis = reactions.join(', ');
            if ('antiTagStatus' in body) u.antiTagStatus = !!body.antiTagStatus;
            if ('groupAdminTools' in body) u.groupAdmin = !!body.groupAdminTools;
            if ('antiLink' in body) {
                const adminActive = ('groupAdminTools' in body) ? !!body.groupAdminTools : !!u.groupAdmin;
                u.antilink = !!body.antiLink && adminActive;
            }
            if ('groupChatAI' in body) u.groupChatAI = !!body.groupChatAI;
            if ('voiceNotes' in body) u.voiceNotes = !!body.voiceNotes;
            if ('imageAI' in body) u.imageAI = body.imageAI;
            if ('voiceReplies' in body) u.voiceReplies = body.voiceReplies;
            if ('commandPrefix' in body) u.commandPrefix = String(body.commandPrefix || '.').slice(0, 3) || '.';
            if ('mode' in body) { u.mode = body.mode; u.modeVersion = 2; }
            if ('browserMode' in body) u.browserMode = body.browserMode;
            if ('aiSystemPrompt' in body) {
                u.botInstructions = String(body.aiSystemPrompt || '').slice(0, 1000);
                u.persona = u.botInstructions;
            }
            if ('presence' in body) {
                u.presence = normalizePresence(body.presence);
            } else if ('ghostMode' in body) {
                u.presence = body.ghostMode ? 'off' : 'auto';
            }

            if (wantsChat !== undefined) u.autoreply = wantsChat;
        });
        if (!saved) return res.status(500).json({ error: 'Could not save settings. Try again.' });
        res.json({ ok: true, settings: settingsToV2(saved) });
    }));

    // A re-registered name belongs to a different account. For old notifications
    // without an account epoch, only show messages sent during this account's life.
    function visibleTo(n, user) {
        const target = n.target_username || n.user_id || (n.target === 'all' ? null : n.target);
        if (!target) return true;
        if (target !== user.username) return false;
        return n.targetCreatedAt != null
            ? n.targetCreatedAt === user.createdAt
            : (n.created_at_ts || Date.parse(n.created_at)) >= user.createdAt;
    }

    // User notifications
    app.get('/api/notifications', requireUser, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const username = req.session.user.username;
        const reads = loadNotifReads();
        const readSet = new Set(Array.isArray(reads[username]) ? reads[username] : []);
        const all = loadNotificationsStore();
        const items = all
            .filter(n => visibleTo(n, req.session.user))
            .filter(n => !readSet.has(n.id))
            .sort((a, b) => (b.created_at_ts || 0) - (a.created_at_ts || 0))
            .slice(0, 10)
            .map(n => ({ id: n.id, title: n.title, message: n.message, type: n.type || 'announcement', created_at: n.created_at }));
        const ann = readAnnouncement();
        if (ann && !ann.notificationId && !readSet.has(ann.id)) {
            items.unshift({ id: ann.id, title: 'Announcement', message: ann.text, type: 'announcement', created_at: new Date(ann.ts).toISOString() });
        }
        const reminder = expiryReminder(readDB()[username]);
        if (reminder && !readSet.has(reminder.id)) items.unshift(reminder);
        res.json({ notifications: items });
    });

    app.post('/api/notifications/:id/dismiss', writeLimiter, requireUser, (req, res) => {
        const username = req.session.user.username;
        const id = String(req.params.id || '');
        if (!id) return res.status(400).json({ error: 'Invalid notification ID.' });
        const list = loadNotificationsStore();
        const item = list.find(n => n.id === id && visibleTo(n, req.session.user));
        const ann = readAnnouncement();
        if (!item && expiryReminder(readDB()[username])?.id !== id && (!ann || ann.notificationId || ann.id !== id)) {
            return res.status(404).json({ error: 'Notification not found.' });
        }
        const reads = loadNotifReads();
        const arr = new Set(Array.isArray(reads[username]) ? reads[username] : []);
        const wasRead = arr.has(id);
        arr.add(id);
        reads[username] = [...arr];
        if (!wasRead) {
            saveNotifReads(reads);
            if (item) {
                item.read_count = (item.read_count || 0) + 1;
                saveNotificationsStore(list);
            }
        }
        eventHub.notifyUser(username, 'notifications', { reason: 'dismissed', id }, { excludeSessionId: req.sessionID });
        res.json({ ok: true });
    });

    // Admin notifications
    app.get(['/api/admin/notifications', '/api/admin/notifications-v2'], requireUser, requireAdmin, (req, res) => {
        const items = loadNotificationsStore().sort((a, b) => (b.created_at_ts || 0) - (a.created_at_ts || 0)).slice(0, 50);
        res.json({ notifications: items });
    });

    app.post(['/api/admin/notifications', '/api/admin/notifications-v2'], writeLimiter, requireUser, requireAdmin, (req, res) => {
        const body = req.body || {};
        if (typeof body.title !== 'string' || typeof body.message !== 'string' ||
            ('sendWhatsapp' in body && typeof body.sendWhatsapp !== 'boolean') ||
            ('direct' in body && typeof body.direct !== 'boolean')) {
            return res.status(400).json({ error: 'Invalid notification fields.' });
        }
        if (body.direct && !body.targetUserId) return res.status(400).json({ error: 'Select an existing recipient.' });
        const title = body.title.trim();
        const message = body.message.trim();
        if (!title || title.length > 120) return res.status(400).json({ error: 'Title is required (1 to 120 characters).' });
        if (!message || message.length > 2000) return res.status(400).json({ error: 'Message is required (1 to 2000 characters).' });
        const type = body.type ?? 'announcement';
        if (!['announcement', 'info', 'warning', 'alert'].includes(type)) {
            return res.status(400).json({ error: 'Invalid notification type.' });
        }
        const users = readDB();
        let targetUserId = req.body?.targetUserId ?? null;
        // New clients use null for broadcast. Keep the legacy "all" sentinel
        // only when it cannot be confused with an actual account.
        if (targetUserId === '' || (targetUserId === 'all' && !req.body?.direct && !Object.hasOwn(users, 'all'))) targetUserId = null;
        if (targetUserId !== null && (typeof targetUserId !== 'string' || !Object.hasOwn(users, targetUserId))) {
            return res.status(400).json({ error: 'Select an existing recipient.' });
        }
        const n = {
            id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
            user_id: targetUserId,
            target: targetUserId || 'all',
            target_username: targetUserId,
            targetCreatedAt: targetUserId ? users[targetUserId].createdAt || 0 : null,
            title, message, type,
            send_whatsapp: body.sendWhatsapp !== false,
            created_at: new Date().toISOString(),
            created_at_ts: Date.now(),
            read_count: 0,
            delivered_count: 0,
        };
        const list = loadNotificationsStore();
        list.push(n);
        if (list.length > 200) list.splice(0, list.length - 200);
        try { saveNotificationsStore(list); } catch (e) { return res.status(500).json({ error: 'Could not save notification.' }); }
        // Legacy /api/status mirrors broadcasts. The dashboard already has the
        // notification itself, so it must not render a second, undismissable copy.
        if (!targetUserId) {
            try { setAnnouncement(message, n.id); } catch (e) { console.error('[Manager] Failed to mirror announcement:', e.message); }
        }

        if (n.send_whatsapp) {
            const notifText = `📢 *[${n.type.toUpperCase()}] ${n.title}*\n\n${n.message}`;
            if (targetUserId) {
                const inst = instances.get(targetUserId);
                if (inst && inst.child && inst.status === 'online') {
                    try { inst.child.send({ type: 'SEND_NOTIFICATION', notificationId: n.id, text: notifText }); } catch {}
                }
            } else {
                for (const [, inst] of instances.entries()) {
                    if (inst && inst.child && inst.status === 'online') {
                        try { inst.child.send({ type: 'SEND_NOTIFICATION', notificationId: n.id, text: notifText }); } catch {}
                    }
                }
            }
        }

        if (targetUserId) eventHub.notifyUser(targetUserId, 'notifications', { reason: 'created', id: n.id });
        else eventHub.notifyAll('notifications', { reason: 'created', id: n.id });

        res.status(201).json({ ok: true, notification: n });
    });

    app.delete(['/api/admin/notifications/:id', '/api/admin/notifications-v2/:id'], writeLimiter, requireUser, requireAdmin, (req, res) => {
        const id = String(req.params.id || '');
        const list = loadNotificationsStore();
        const idx = list.findIndex(n => n.id === id);
        if (idx === -1) return res.status(404).json({ error: 'Notification not found.' });
        const removed = list[idx];
        list.splice(idx, 1);
        try { saveNotificationsStore(list); } catch (e) { return res.status(500).json({ error: 'Could not delete notification.' }); }
        if (readAnnouncement()?.notificationId === id) {
            try { setAnnouncement(''); } catch (e) { console.error('[Manager] Failed to clear announcement:', e.message); }
        }
        const target = removed?.target_username || removed?.user_id || null;
        if (target) eventHub.notifyUser(target, 'notifications', { reason: 'deleted', id });
        else eventHub.notifyAll('notifications', { reason: 'deleted', id });
        res.json({ ok: true, id });
    });

    // Admin settings (admin WhatsApp contact + groq key)
    function handleGetAdminSettings(req, res) {
        const adminWhatsApp = contactNumber(readAppSettings());
        res.json({ ok: true, adminWhatsApp, groqConfigured: getGroqStatus().configured, groqFromEnvironment: !!config.GROQ_API_KEY });
    }
    app.get(['/api/admin/settings', '/api/admin/settings-v2'], requireUser, requireAdmin, handleGetAdminSettings);

    async function handleSaveAdminSettings(req, res) {
        const body = req.body || {};
        const patch = {};
        if (!Object.keys(body).length || Object.entries(body).some(([key, value]) =>
            !['adminWhatsApp', 'groqApiKey'].includes(key) || typeof value !== 'string')) {
            return res.status(400).json({ error: 'Invalid administrator settings.' });
        }
        if ('adminWhatsApp' in body) {
            try { patch.adminWhatsApp = normalizePhone(body.adminWhatsApp.trim()) || ''; }
            catch (err) { return res.status(400).json({ error: err.message }); }
            patch.admin_whatsapp = '';
        }
        if (typeof body.groqApiKey === 'string') {
            if (config.GROQ_API_KEY) return res.status(409).json({ error: 'The server environment manages this key.' });
            patch.groqApiKey = body.groqApiKey.trim();
            if (patch.groqApiKey && patch.groqApiKey.length < 10) return res.status(400).json({ error: 'Invalid Groq API key.' });
            patch.groq_api_key = '';
        }
        // Workers resolve the persisted key on every request. Never publish a
        // change to a running worker before the write has succeeded.
        let saved;
        try { saved = writeAppSettings(patch); } catch (e) { return res.status(500).json({ error: 'Could not save settings.' }); }
        res.json({ ok: true, adminWhatsApp: contactNumber(saved), groqConfigured: getGroqStatus().configured });
    }
    app.post(['/api/admin/settings', '/api/admin/settings-v2'], writeLimiter, requireUser, requireAdmin, ah(handleSaveAdminSettings));
    app.patch(['/api/admin/settings', '/api/admin/settings-v2'], writeLimiter, requireUser, requireAdmin, ah(handleSaveAdminSettings));

    function activeSessionActor(db, sessionUser, requireAdminRole = false) {
        if (!sessionUser || !Object.hasOwn(db, sessionUser.username)) return false;
        const actor = db[sessionUser.username];
        if (!actor || actor.suspended) return false;
        if ((actor.createdAt || 0) !== (sessionUser.createdAt || 0)) return false;
        if ((actor.passwordVersion || 0) !== (sessionUser.passwordVersion || 0)) return false;
        return !requireAdminRole || !!actor.isAdmin;
    }

    // Admin user operations: DELETE /api/admin/users/:userId
    app.delete('/api/admin/users/:userId', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = String(req.params.userId || '').trim().toLowerCase();
        if (!/^[a-z0-9]{2,20}$/.test(username)) return res.status(400).json({ error: 'Invalid user ID.' });
        if (username === req.session.user.username) {
            return res.status(400).json({ error: 'You cannot delete your own account.' });
        }
        const db = loadDB();
        if (!isValidUsername(username) || !Object.hasOwn(db, username)) return res.status(404).json({ error: 'User not found.' });
        const isLastAdmin = db[username]?.isAdmin && Object.values(db).filter(u => u.isAdmin).length <= 1;
        if (isLastAdmin) return res.status(400).json({ error: 'Cannot delete the last admin account.' });

        let deleted = false;
        let denied = false;
        const txOk = await dbTransaction((tdb) => {
            if (!activeSessionActor(tdb, req.session.user, true)) { denied = true; return; }
            if (!Object.hasOwn(tdb, username)) return;
            const last = tdb[username].isAdmin && Object.values(tdb).filter(u => u.isAdmin).length <= 1;
            if (last) return;
            delete tdb[username];
            deleted = true;
        });
        if (!txOk) return res.status(500).json({ error: 'Delete failed due to a server error. Try again.' });
        if (denied) return res.status(403).json({ error: 'Administrator access has changed.' });
        if (!deleted) return res.status(400).json({ error: 'Account no longer exists or is the last admin.' });

        eventHub.disconnectUser(username);
        await stopUserBot(username);
        try {
            const reads = loadNotifReads();
            if (Object.hasOwn(reads, username)) { delete reads[username]; saveNotifReads(reads); }
        } catch {}

        const sessionDir = path.join(SESSION_BASE, username);
        try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (e) {
            console.error(`[Manager] Failed to remove session dir for ${username}:`, e.message);
            return res.status(500).json({ error: 'Account deleted but its credentials could not be removed. The username is blocked until cleanup.' });
        }
        auditLog.record('admin.user.delete', req.session.user.username, { ip: req.ip, target: username });
        eventHub.notifyAdmins('admin', { reason: 'user-deleted', username });
        res.json({ ok: true, status: 'ok' });
    }));

    // Hold the worker replacement lock from the state commit through disk cleanup.
    async function unlink(req, res, username) {
        if (!/^[a-z0-9]{2,20}$/.test(username)) return res.status(400).json({ error: 'Invalid user ID.' });
        const accounts = readDB();
        if (!isValidUsername(username) || !Object.hasOwn(accounts, username)) return res.status(404).json({ error: 'User not found.' });
        if (replacingWorkers.has(username)) return res.status(409).json({error:'Worker is changing state. Try again.'});
        const isAdminRoute = !!req.params.userId;
        replacingWorkers.add(username);
        try {
            let denied = false;
            const saved = await dbTransaction(db => {
                if (!activeSessionActor(db, req.session.user, isAdminRoute)) { denied = true; return; }
                if (!Object.hasOwn(db, username) || db[username].createdAt !== accounts[username].createdAt) {
                    throw Error('Account changed');
                }
                db[username].running = false;
                db[username].updatedAt = Date.now();
            });
            if (denied) return res.status(403).json({ error: 'Account access has changed.' });
            if (!saved) return res.status(503).json({error:'Could not save bot state.'});
            clearPendingRestart(username);
            const inst = instances.get(username);
            let logoutSent = false;
            if (inst?.status === 'online' && inst.child.connected) {
                inst.stopRequested = true;
                inst.status = 'stopping';
                logoutSent = await require('./worker-lifecycle').requestLogout(inst.child);
            }
            await stopUserBot(username);
            try { fs.rmSync(path.join(SESSION_BASE, username), {recursive:true, force:true}); }
            catch { return res.status(500).json({error:'Bot stopped but local credentials could not be removed.'}); }
            auditLog.record(isAdminRoute ? 'admin.bot.unlink' : 'user.bot.unlink', req.session.user.username, {ip:req.ip, target:username});
            eventHub.notifyUser(username, 'session', { reason: 'unlink' });
            eventHub.notifyAdmins('admin', { reason: 'unlink', username });
            res.json({ok:true, status:'disconnected', logoutSent});
        } finally { replacingWorkers.delete(username); }
    }
    app.delete('/api/session/link', writeLimiter, requireUser, ah((req,res) =>
        unlink(req, res, req.session.user.username)));
    app.delete('/api/admin/users/:userId/bot', writeLimiter, requireUser, requireAdmin, ah((req,res) =>
        unlink(req, res, req.params.userId.trim().toLowerCase())));

    // Admin user operations: PATCH /api/admin/users/:userId (e.g. enabled, rentalDays, isAdmin)
    app.patch('/api/admin/users/:userId', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = String(req.params.userId || '').trim().toLowerCase();
        if (!/^[a-z0-9]{2,20}$/.test(username)) return res.status(400).json({ error: 'Invalid user ID.' });
        const body = req.body || {};
        const fields = Object.keys(body);
        const patch = body.permissions;
        const permissionUpdate = 'blockedFeatures' in body || 'permissions' in body;
        if (!fields.length || fields.some(key => !['enabled', 'isAdmin', 'rentalDays', 'suspended', 'blockedFeatures', 'permissions'].includes(key)) ||
            ('permissions' in body && (fields.length !== 1 || !patch || typeof patch !== 'object' ||
                Array.isArray(patch) || !Object.keys(patch).length ||
                Object.entries(patch).some(([key, allowed]) => !FEATURES.includes(key) || typeof allowed !== 'boolean'))) ||
            ('suspended' in body && (typeof body.suspended !== 'boolean' || fields.length !== 1)) ||
            ('blockedFeatures' in body && (fields.length !== 1 || !Array.isArray(body.blockedFeatures) ||
                body.blockedFeatures.length > FEATURES.length || body.blockedFeatures.some(key => !FEATURES.includes(key)))) ||
            ('enabled' in body && typeof body.enabled !== 'boolean') ||
            ('isAdmin' in body && typeof body.isAdmin !== 'boolean')) {
            return res.status(400).json({ error: 'Invalid account update.' });
        }
        if ('rentalDays' in body && (!Number.isInteger(body.rentalDays) || body.rentalDays < 1 || body.rentalDays > 3650)) {
            return res.status(400).json({ error: 'Rental days must be an integer from 1 to 3650.' });
        }
        if ('isAdmin' in body && username === req.session.user.username) {
            return res.status(400).json({ error: 'You cannot change your own administrator role.' });
        }
        const accounts = readDB();
        const original = accounts[username];
        if (!isValidUsername(username) || !Object.hasOwn(accounts, username)) return res.status(404).json({ error: 'User not found.' });
        const expected = req.get('X-Account-Created');
        if (expected && String(original.createdAt || 0) !== expected) {
            return res.status(409).json({error:'This account was replaced. Refresh the list before editing.'});
        }
        if (body.enabled && replacingWorkers.has(username)) return res.status(409).json({error:'Worker is changing state. Try again.'});
        if (body.enabled && instances.size >= getMaxInstances() && !instances.has(username)) {
            return res.status(503).json({ error: 'No worker slots are available.' });
        }
        const existing = instances.get(username);
        if (body.enabled && (existing?.stopRequested || existing?.status === 'stopping')) {
            return res.status(409).json({ error: 'The previous worker is still stopping.' });
        }

        // Calculate access and desired worker state together. A renewal can
        // therefore start an expired account without a second request.
        let updated;
        let denied = '';
        const saved = await dbTransaction(db => {
            if (!activeSessionActor(db, req.session.user, true)) {
                denied = 'Administrator access has changed.';
                return;
            }
            if (!Object.hasOwn(db, username) || db[username].createdAt !== original.createdAt) return;
            const now = Date.now();
            const next = { ...db[username], updatedAt: now };
            if ('suspended' in body || permissionUpdate) {
                if (next.isAdmin || username === req.session.user.username) {
                    denied = 'These changes only apply to member accounts.';
                    return;
                }
                if ('suspended' in body) {
                    if (body.suspended && !next.suspended) next.passwordVersion = (next.passwordVersion || 0) + 1;
                    next.suspended = body.suspended;
                    if (next.suspended) next.running = false;
                } else {
                    // Merge just the edited permissions against the latest committed row.
                    // Older clients may still submit the full blockedFeatures list.
                    const blocked = new Set(body.blockedFeatures ?? next.blockedFeatures);
                    for (const [key, allowed] of Object.entries(patch || {})) {
                        if (allowed) blocked.delete(key);
                        else blocked.add(key);
                    }
                    next.blockedFeatures = [...blocked];
                    restrict(next);
                }
            }
            if (next.suspended && (body.enabled || body.isAdmin)) {
                denied = 'Restore this account first.';
                return;
            }
            if ('rentalDays' in body) {
                const day = 86400000;
                next.rentalExpiresAt = Math.max(now, next.rentalExpiresAt || 0) + body.rentalDays * day;
                next.rentalDays = Math.ceil((next.rentalExpiresAt - now) / day);
            }
            if ('isAdmin' in body) {
                next.isAdmin = body.isAdmin;
                if (body.isAdmin) next.blockedFeatures = [];
            }
            if (body.enabled && rentalExpired(next, now)) {
                denied = 'Renew this account before enabling its worker.';
                return;
            }
            if ('enabled' in body) next.running = body.enabled;
            if (rentalExpired(next, now)) next.running = false;
            db[username] = next;
            updated = next;
        });
        if (!saved) return res.status(503).json({ error: 'Could not save account settings.' });
        if (denied) return res.status(403).json({ error: denied });
        if (!updated) return res.status(404).json({ error: 'Account no longer exists.' });

        auditLog.record('admin.user.update', req.session.user.username, { ip: req.ip, target: username, fields });
        if (updated.suspended) eventHub.disconnectUser(username);
        else eventHub.notifyUser(username, 'session', { reason: 'account-updated' });
        eventHub.notifyAdmins('admin', { reason: 'user-updated', username });
        if (updated.suspended || body.enabled === false || rentalExpired(updated)) {
            clearPendingRestart(username);
            await stopUserBot(username);
        } else if (permissionUpdate) {
            const worker = instances.get(username);
            if (worker && !worker.stopRequested && worker.status !== 'stopping' && !replacingWorkers.has(username)) {
                try {
                    await new Promise((resolve, reject) => worker.child.send(
                        {type:'SETTINGS', settings:workerSettingsPayload(updated)},
                        err => err ? reject(err) : resolve()));
                } catch {
                    if (instances.get(username) === worker && !replacingWorkers.has(username)) {
                        await stopUserBot(username);
                        const stopped = await dbTransaction(db => {
                            if (Object.hasOwn(db, username) && db[username].createdAt === updated.createdAt && !instances.has(username)) {
                                db[username].running = false;
                            }
                        });
                        if (!stopped) return res.status(503).json({error:'Permissions saved. Check worker status before restarting.'});
                        return res.status(503).json({error:'Permissions saved. Worker stopped because syncing failed.'});
                    }
                }
            }
        } else if (body.enabled && !instances.has(username)) {
            try {
                const started = await startUserBot(username, false);
                if (started !== 'started') throw new Error('Cannot start worker.');
            } catch (err) {
                const rolledBack = await dbTransaction(db => {
                    if (Object.hasOwn(db, username) && db[username].createdAt === updated.createdAt && !instances.has(username)) {
                        db[username].running = false;
                    }
                });
                if (!rolledBack) return res.status(503).json({ error: 'Could not persist the worker failure.' });
                return res.status(503).json({ error: 'Account settings saved, but the worker could not start. Retry enabling it.' });
            }
        }
        res.json({ ok: true });
    }));
};
