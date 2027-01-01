'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { expiryReminder } = require('../account-policy');
const { loadDB, readDB } = require('../db');
const { loadInvites, inviteStatus, inviteTransaction } = require('../invites');
const { testGroq, getGroqStatus } = require('../groqAI');
const { freshPairing, rentalExpired, sessionStatus } = require('../pairing-state');

const noopHub = { notifyUser() {}, notifyAdmins() {}, notifyAll() {}, disconnectUser() {}, disconnectSession() {}, subscribe() { return false; }, closeAll() {} };

function registerAdminRoutes(app, deps) {
    const {
        SESSION_BASE, dbTransaction, instances, lastPairingCodeCache,
        getMaxInstances, saveMaxInstances, startFromDashboard, stopUserBot,
        workerMemory, writeLimiter, requireUser, requireAdmin,
        currentLogin, isValidUsername, ah, auditLog, memUsage,
        eventHub = noopHub
    } = deps;

    const ANNOUNCE_PATH = path.join(SESSION_BASE, 'announcement.json');

    function readAnnouncement() {
        try {
            const j = JSON.parse(fs.readFileSync(ANNOUNCE_PATH, 'utf8'));
            return j.audience === 'all' && j.id && typeof j.text === 'string' ? j : null;
        } catch { return null; }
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

    function adminTarget(req) {
        const { username } = req.body || {};
        const clean = typeof username === 'string' ? username.trim().toLowerCase() : '';
        if (!isValidUsername(clean)) return null;
        let db;
        try { db = readDB(); } catch { return null; }
        return Object.hasOwn(db, clean) ? clean : null;
    }

    function buildInviteLink(req, code) {
        let base = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (req.protocol + '://' + req.get('host'))).trim();
        if (base && !/^https?:\/\//i.test(base)) base = 'https://' + base;
        return base.replace(/\/+$/, '') + '/register?code=' + encodeURIComponent(code);
    }

    function inviteTxFailed(res, err) {
        console.error('[Invites] Transaction failed:', err.message);
        if (!res.headersSent) res.status(503).json({ status: 'error', message: 'Invite store temporarily unavailable.' });
    }

    app.get('/api/admin/users', requireUser, requireAdmin, (req, res) => {
        const db = readDB();
        const users = Object.keys(db).map(u => {
            const inst = instances.get(u) || null;
            const data = db[u];
            const pairing = freshPairing(inst, lastPairingCodeCache.get(u));
            const v2Status = sessionStatus(inst, data, null, pairing);
            return {
                username: u,
                suspended: !!data.suspended,
                blockedFeatures: data.blockedFeatures || [],
                renewalDue: !!expiryReminder(data),
                displayName: data.displayName || '',
                isAdmin: !!data.isAdmin,
                running: !!data.running,
                errorMsg: inst?.errorMsg || null,
                presence: data.presence || 'auto',
                browserMode: data.browserMode === 'web' ? 'web' : 'android',
                features: {
                    autoreply: !!data.autoreply,
                    antideleteMsg: (('antideleteMsg' in data) ? data.antideleteMsg : data.antidelete) !== false,
                    antideleteStatus: (('antideleteStatus' in data) ? data.antideleteStatus : data.antidelete) !== false,
                    antiedit: data.antiedit !== false,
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
        res.json({ users, activeCount: instances.size, maxCount: getMaxInstances() });
    });

    app.post('/api/admin/bot/start', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = adminTarget(req);
        if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
        const ok = await startFromDashboard(username, res);
        if (ok) {
            auditLog.record('admin.bot.start', req.session.user.username, { ip: req.ip, target: username });
            eventHub.notifyUser(username, 'session', { reason: 'admin-bot' });
            eventHub.notifyAdmins('admin', { reason: 'admin-bot', username });
        }
    }));

    app.post('/api/admin/bot/stop', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = adminTarget(req);
        if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
        const actor = req.session.user.username;
        let outcome = 'missing';
        const saved = await dbTransaction((db) => {
            if (!Object.hasOwn(db, actor) || !currentLogin(req.session.user, db) || !db[actor].isAdmin) {
                outcome = 'forbidden';
                return;
            }
            if (!Object.hasOwn(db, username)) return;
            db[username].running = false;
            outcome = 'ok';
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the account state. Try again.' });
        if (outcome === 'forbidden') return res.status(403).json({ status: 'error', message: 'Admin access required.' });
        if (outcome !== 'ok') return res.status(404).json({ status: 'error', message: 'User not found.' });
        await stopUserBot(username);
        auditLog.record('admin.bot.stop', actor, { ip: req.ip, target: username });
        eventHub.notifyUser(username, 'session', { reason: 'admin-bot' });
        eventHub.notifyAdmins('admin', { reason: 'admin-bot', username });
        res.json({ status: 'ok' });
    }));

    app.post('/api/admin/bot/restart', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = adminTarget(req);
        if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
        const ok = await startFromDashboard(username, res, true);
        if (ok) {
            auditLog.record('admin.bot.restart', req.session.user.username, { ip: req.ip, target: username });
            eventHub.notifyUser(username, 'session', { reason: 'admin-bot' });
            eventHub.notifyAdmins('admin', { reason: 'admin-bot', username });
        }
    }));

    app.post('/api/admin/user/delete', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const username = adminTarget(req);
        if (!username) return res.status(400).json({ status: 'error', message: 'Invalid user.' });
        const actor = req.session.user.username;
        if (username === actor) return res.status(400).json({ status: 'error', message: 'You cannot delete your own account.' });

        const db = loadDB();
        if (db[username]?.isAdmin && Object.values(db).filter(u => u.isAdmin).length <= 1) {
            return res.status(400).json({ status: 'error', message: 'Cannot delete the last admin account.' });
        }

        let deleted = false;
        let forbidden = false;
        const txOk = await dbTransaction((txDb) => {
            if (!Object.hasOwn(txDb, actor) || !currentLogin(req.session.user, txDb) || !txDb[actor].isAdmin) {
                forbidden = true;
                return;
            }
            if (!Object.hasOwn(txDb, username)) return;
            const lastAdmin = txDb[username].isAdmin && Object.values(txDb).filter(u => u.isAdmin).length <= 1;
            if (lastAdmin) return;
            delete txDb[username];
            deleted = true;
        });
        if (!txOk) return res.status(500).json({ status: 'error', message: 'Delete failed due to a server error. Try again.' });
        if (forbidden) return res.status(403).json({ status: 'error', message: 'Admin access required.' });
        if (!deleted) return res.status(400).json({ status: 'error', message: 'Account no longer exists or is the last admin.' });

        eventHub.disconnectUser(username);
        await stopUserBot(username);
        const sessionDir = path.join(SESSION_BASE, username);
        let dirRemoved = true;
        try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (e) {
            dirRemoved = false;
            console.error(`[Manager] Failed to remove session dir for ${username}:`, e.message);
        }
        try {
            const readsFile = path.join(SESSION_BASE, 'notification_reads.json');
            if (fs.existsSync(readsFile)) {
                const reads = JSON.parse(fs.readFileSync(readsFile, 'utf8'));
                if (reads && typeof reads === 'object' && Object.hasOwn(reads, username)) {
                    delete reads[username];
                    const tmp = readsFile + '.tmp.' + process.pid + '.' + Date.now();
                    fs.writeFileSync(tmp, JSON.stringify(reads, null, 2), { mode: 0o600 });
                    fs.renameSync(tmp, readsFile);
                }
            }
        } catch {}
        auditLog.record('admin.user.delete', actor, { ip: req.ip, target: username });
        eventHub.notifyAdmins('admin', { reason: 'user-deleted', username });
        console.log(`[Manager] Deleted user ${username}`);
        res.json(dirRemoved ? { status: 'ok' } : { status: 'ok', warning: 'Account deleted, but its session files could not be removed from disk.' });
    }));

    app.get('/api/admin/announcement', requireUser, requireAdmin, (req, res) => {
        res.json({ announcement: getAnnouncement() });
    });
    app.post('/api/admin/announcement', writeLimiter, requireUser, requireAdmin, (req, res) => {
        const announcement = setAnnouncement(req.body?.text);
        auditLog.record('admin.announcement', req.session.user.username, { ip: req.ip, length: String(announcement || '').length });
        eventHub.notifyAll('notifications', { reason: 'announcement' });
        res.json({ status: 'ok', announcement });
    });

    app.get('/api/admin/audit', requireUser, requireAdmin, ah(async (req, res) => {
        const parsed = parseInt(req.query.limit, 10);
        const limit = Math.max(1, Math.min(Number.isFinite(parsed) ? parsed : 100, 500));
        res.json({ status: 'ok', entries: await auditLog.tail(limit) });
    }));

    app.get('/api/admin/config', requireUser, requireAdmin, (req, res) => {
        res.json({ maxInstances: getMaxInstances(), groq: getGroqStatus() });
    });
    app.get(['/api/admin/groq-test', '/api/groq-test'], writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const result = await testGroq();
        res.json({ ...result, status: result.ok ? 'success' : 'error', groq: getGroqStatus() });
    }));
    app.post('/api/admin/config', writeLimiter, requireUser, requireAdmin, ah(async (req, res) => {
        const n = parseInt(req.body?.maxInstances, 10);
        if (!Number.isFinite(n) || n < 1 || n > 50) return res.status(400).json({ status: 'error', message: 'Max bots must be between 1 and 50.' });
        if (!saveMaxInstances(n)) return res.status(500).json({ status: 'error', message: 'Could not save the setting. Check the session directory permissions.' });
        auditLog.record('admin.config', req.session.user.username, { ip: req.ip, maxInstances: getMaxInstances() });
        console.log(`[Manager] Max instances changed to ${n} by ${req.session.user.username}`);
        res.json({ status: 'ok', maxInstances: getMaxInstances() });
    }));

    app.get('/api/admin/performance', requireUser, requireAdmin, (req, res) => {
        const manager = memUsage();
        const workers = workerMemory();
        const commands = { received: 0, processed: 0, failed: 0, acknowledged: 0, submitted: 0, rejected: 0 };
        for (const inst of instances.values()) {
            for (const key of Object.keys(commands)) commands[key] += inst.activity?.[key] || 0;
        }
        res.json({ manager, workers, commands, totalRssMb: manager.rss + workers.rss });
    });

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

    function handleInviteCreate(req, res) {
        const body = req.body || {};
        const optionalInt = (value, max) => {
            if (value == null || value === '') return null;
            if (typeof value !== 'number' && typeof value !== 'string') return NaN;
            const n = Number(value);
            return Number.isInteger(n) && n > 0 && n <= max ? n : NaN;
        };
        const maxUses = body.maxUses === undefined && !req.path.toLowerCase().replace(/\/$/, '').endsWith('/create')
            ? 1 : optionalInt(body.maxUses, 999);
        const rentalDays = optionalInt(body.rentalDays, 365) ?? 30;
        const days = optionalInt(body.expiresInDays, 3650);
        const hours = optionalInt(body.expiresInHours, 3650 * 24);
        if ([maxUses, rentalDays, days, hours].some(Number.isNaN) || (days && hours)) {
            return res.status(400).json({ error: 'Use positive whole numbers and specify expiry in either hours or days.' });
        }
        const lifetimeHours = days ? days * 24 : hours;
        let created = null, createdEntry = null, error = null;
        inviteTransaction((invites) => {
            if (Object.keys(invites).length >= 200) { error = 'Too many invite codes. Delete some first.'; return; }
            const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
            const part = (n) => Array.from(crypto.randomBytes(n)).map(b => alphabet[b % alphabet.length]).join('');
            let code;
            do { code = 'INV-' + part(6); } while (invites[code]);
            const createdAt = Date.now();
            invites[code] = {
                createdAt, createdBy: req.session.user.username,
                uses: 0, maxUses,
                expiresAt: lifetimeHours ? createdAt + lifetimeHours * 3600000 : null,
                rentalDays, revoked: false
            };
            created = code;
            createdEntry = invites[code];
        }).then(() => {
            if (error) return res.status(400).json({ status: 'error', message: error, error });
            if (!created) return res.status(503).json({ status: 'error', message: 'Invite store temporarily unavailable.', error: 'Invite store temporarily unavailable.' });
            auditLog.record('admin.invite.create', req.session.user.username, { ip: req.ip, code: created, maxUses, expiresInDays: days, expiresInHours: hours, rentalDays });
            console.log(`[Invites] Created invite by ${req.session.user.username}`);
            const url = buildInviteLink(req, created);
            res.json({ status: 'ok', ok: true, code: created, invite: createdEntry, url, inviteLink: url, expiresInHours: lifetimeHours, rentalDays: createdEntry.rentalDays || 30 });
        }).catch((err) => inviteTxFailed(res, err));
    }
    app.post('/api/admin/invites/create', writeLimiter, requireUser, requireAdmin, handleInviteCreate);
    app.post('/api/admin/invites', writeLimiter, requireUser, requireAdmin, handleInviteCreate);
    app.post('/api/admin/invites/revoke', writeLimiter, requireUser, requireAdmin, (req, res) => {
        const code = String(req.body?.id || req.body?.code || '').trim().toUpperCase();
        let found = false;
        inviteTransaction((invites) => {
            if (!invites[code]) return;
            invites[code].revoked = true;
            found = true;
        }).then(() => {
            if (!found) return res.status(404).json({ status: 'error', message: 'Unknown invite code.', error: 'Invite not found.' });
            auditLog.record('admin.invite.revoke', req.session.user.username, { ip: req.ip, code });
            console.log(`[Invites] Revoked ${code} by ${req.session.user.username}`);
            res.json({ status: 'ok', ok: true, id: code });
        }).catch((err) => inviteTxFailed(res, err));
    });
    app.post('/api/admin/invites/delete', writeLimiter, requireUser, requireAdmin, (req, res) => {
        const code = String(req.body?.code || req.body?.id || '').trim().toUpperCase();
        let found = false;
        inviteTransaction((invites) => {
            if (!invites[code]) return;
            delete invites[code];
            found = true;
        }).then(() => {
            if (!found) return res.status(404).json({ status: 'error', message: 'Unknown invite code.' });
            auditLog.record('admin.invite.delete', req.session.user.username, { ip: req.ip, code });
            console.log(`[Invites] Deleted ${code} by ${req.session.user.username}`);
            res.json({ status: 'ok' });
        }).catch((err) => inviteTxFailed(res, err));
    });

    return { readAnnouncement, getAnnouncement, setAnnouncement };
}

module.exports = { registerAdminRoutes };
