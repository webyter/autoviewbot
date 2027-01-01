'use strict';

const { violatesPolicy } = require('../account-policy');
const { loadDB, readDB } = require('../db');
const { getGroqStatus } = require('../groqAI');
const { parseEmojis } = require('../command-parser');
const { freshQr, rentalExpired } = require('../pairing-state');
const { workerSettingsPayload } = require('../worker-settings');
const backup = require('../backup');
const { ALLOWED_PRESENCE } = require('./security');

const noopHub = { notifyUser() {}, notifyAdmins() {}, notifyAll() {}, disconnectUser() {}, disconnectSession() {}, subscribe() { return false; }, closeAll() {} };

const ALLOWED_FEATURES = new Set([
    'autoreply', 'antideleteMsg', 'antideleteStatus', 'antiedit', 'autostatus',
    'statusReact', 'anticall', 'antilink', 'groupAdmin', 'antiTagStatus', 'antivv', 'mode'
]);
const EDITABLE_LISTS = new Set(['allow', 'block', 'admins']);

function registerSettingsRoutes(app, deps) {
    const {
        dbTransaction, instances, getMaxInstances, startFromDashboard, stopUserBot,
        writeLimiter, statusLimiter, requireUser, currentLogin, ah, auditLog,
        getAnnouncement, eventHub = noopHub
    } = deps;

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
            } catch (err) { console.warn('[Manager] Could not sync worker settings:', err.message); }
        }
        eventHub.notifyUser(username, 'session', { reason: 'settings' });
        return { ...settings, modeVersion };
    }

    app.post('/settings/toggle', writeLimiter, requireUser, ah(async (req, res) => {
        const { feature } = req.body || {};
        if (!feature || !ALLOWED_FEATURES.has(feature)) return res.status(400).json({ status: 'error', message: 'Invalid feature.' });
        const username = req.session.user.username;
        const currentRow = readDB()[username];
        if (!currentRow) return res.status(404).json({ status: 'error', message: 'Account not found.' });
        if (feature === 'autoreply' && !currentRow.autoreply && !getGroqStatus().configured) {
            return res.status(400).json({ status: 'error', message: 'ChatAI requires a server Groq API key.' });
        }
        let enabled;
        const saved = await saveUserSettings(req.session.user, (db) => {
            if (feature === 'mode') {
                enabled = db[username].mode !== 'public';
                db[username].mode = enabled ? 'public' : (db[username].admins?.length ? 'private' : 'self');
                db[username].modeVersion = 2;
            } else if (feature === 'antilink' && !db[username].groupAdmin) {
                enabled = false;
                db[username].antilink = false;
            } else {
                const current = workerSettingsPayload(db[username])[feature];
                const defaultOn = ['autostatus', 'statusReact', 'antivv', 'antiedit'].includes(feature);
                db[username][feature] = !(current ?? defaultOn);
                enabled = db[username][feature];
            }
            if (feature === 'groupAdmin' && !enabled && db[username].antilink) {
                db[username].antilink = false;
            }
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the setting. Try again.' });
        auditLog.record('user.setting.toggle', username, { ip: req.ip, feature, enabled });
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
        const hasInstr = botInstructions !== undefined;
        const instr = hasInstr ? String(botInstructions ?? '').slice(0, 1000) : null;
        const username = req.session.user.username;
        const saved = await saveUserSettings(req.session.user, (db) => {
            if (botName !== undefined) db[username].botName = String(botName).trim().slice(0, 30);
            if (hasInstr) db[username].persona = db[username].botInstructions = instr;
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the instructions. Try again.' });
        res.json({ status: 'ok' });
    }));

    app.post('/settings/update-lists', writeLimiter, requireUser, ah(async (req, res) => {
        const { key, value } = req.body || {};
        if (!key || !EDITABLE_LISTS.has(key) || typeof value !== 'string') return res.status(400).json({ status: 'error', message: 'Invalid input.' });
        const username = req.session.user.username;
        const cleaned = Array.from(new Set(
            value.split(/[\n,;\s.]+/).map(s => s.replace(/[^0-9]/g, '')).filter(v => v.length >= 8 && v.length <= 15)
        ));
        if (cleaned.length > 200) return res.status(400).json({ status: 'error', message: 'List too long (max 200 numbers).' });
        const saved = await saveUserSettings(req.session.user, (db) => {
            db[username][key] = cleaned;
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the list. Try again.' });
        auditLog.record('user.setting.list', username, { ip: req.ip, list: key, count: cleaned.length });
        res.json({ status: 'ok', key, values: cleaned });
    }));

    app.get('/api/backup/export', requireUser, (req, res) => {
        const username = req.session.user.username;
        const db = readDB();
        if (!Object.hasOwn(db, username)) return res.status(404).json({ status: 'error', message: 'Account not found.' });
        const payload = backup.exportUser(db, username);
        auditLog.record('user.backup.export', username, { ip: req.ip });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="autoviewer-settings.json"');
        res.send(JSON.stringify(payload, null, 2));
    });

    app.post('/api/backup/import', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const previewDb = loadDB();
        let result;
        try {
            result = backup.importUser(previewDb, username, req.body || {});
        } catch (e) {
            return res.status(400).json({ status: 'error', message: e.message });
        }
        if (previewDb[username]?.autoreply && !getGroqStatus().configured) {
            return res.status(400).json({ status: 'error', message: 'ChatAI requires a server Groq API key.' });
        }
        const saved = await saveUserSettings(req.session.user, (db) => {
            backup.importUser(db, username, req.body || {});
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not import the backup.' });
        auditLog.record('user.backup.import', username, { ip: req.ip, applied: result.applied });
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

    app.post('/bot/start', writeLimiter, requireUser, ah(async (req, res) => {
        await startFromDashboard(req.session.user.username, res);
    }));

    app.post('/bot/stop', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        let allowed = false;
        const saved = await dbTransaction((db) => {
            if (!Object.hasOwn(db, username) || !currentLogin(req.session.user, db)) return;
            db[username].running = false;
            allowed = true;
        });
        if (!saved) return res.status(500).json({ status: 'error', message: 'Could not save the account state. Try again.' });
        if (!allowed) return res.status(401).json({ status: 'error', message: 'Session expired.' });
        await stopUserBot(username);
        res.json({ status: 'ok' });
    }));

    app.post(['/bot/restart', '/api/session/restart'], writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const ok = await startFromDashboard(username, res, true);
        if (ok) auditLog.record('user.bot.restart', username, { ip: req.ip });
    }));

    app.post('/api/refresh-qr', writeLimiter, requireUser, ah(async (req, res) => {
        await startFromDashboard(req.session.user.username, res, true);
    }));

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
            maxCount: getMaxInstances(),
            announcement: getAnnouncement()
        });
    });

    return { saveUserSettings };
}

module.exports = { registerSettingsRoutes };
