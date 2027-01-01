'use strict';

const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { secureCookiesEnabled } = require('../proxy-config');
const { loadDB, readDB, saveDB, runExclusive, inviteRequired, adminUsernameList } = require('../db');
const { loadInvites, saveInvites, findLiveInvite, hasActiveInvites } = require('../invites');
const { DEFAULT_REACTIONS } = require('../worker-settings');

const WHATSAPP_ICON_PATH = 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z';

const noopHub = { notifyUser() {}, notifyAdmins() {}, notifyAll() {}, disconnectUser() {}, disconnectSession() {}, subscribe() { return false; }, closeAll() {} };

function registerAuthRoutes(app, deps) {
    const {
        appDir, SESSION_BASE, dbTransaction, instances, replacingWorkers,
        sessionStore, loginLimiter, registerLimiter, writeLimiter,
        sessionContext, deviceId, currentLogin, requireUser, requireAdmin,
        issueCsrfCookie, clearLoginCookies, ah, isValidUsername, auditLog,
        eventHub = noopHub
    } = deps;

    app.get('/favicon.ico', (req, res) => {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
        res.type('image/png').set('Cache-Control', 'public, max-age=86400').send(png);
    });
    app.get('/favicon.svg', (req, res) => {
        res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#059669"/><path d="${WHATSAPP_ICON_PATH}" fill="#fff"/></svg>`
        );
    });
    app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow:'));

    app.get(['/admin', '/admin.html'], requireUser, requireAdmin, (req, res) => {
        res.sendFile(path.join(appDir, 'public', 'admin.html'));
    });

    app.use(express.static(path.join(appDir, 'public'), {
        index: false,
        maxAge: '1h',
        setHeaders: (res, filePath) => {
            if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
            else res.setHeader('Cache-Control', 'public, max-age=3600');
        }
    }));

    app.get(['/', '/index.html'], (req, res) => {
        res.sendFile(path.join(appDir, 'public', 'index.html'));
    });
    app.get('/login', (req, res) => res.redirect('/'));
    app.get(['/register', '/register.html'], (req, res) => {
        res.sendFile(path.join(appDir, 'public', 'register.html'));
    });

    app.get('/api/csrf', (req, res) => {
        const context = sessionContext(req);
        res.set('Cache-Control', 'no-store');
        const user = req.session.user;
        const authenticated = !!user && currentLogin(user, readDB());
        res.json({ token: req.session.csrf, context, authenticated });
    });

    const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
    app.post(['/login', '/api/login'], loginLimiter, ah(async (req, res) => {
        const { username, password } = req.body || {};
        if (typeof username !== 'string' || typeof password !== 'string') return res.status(401).json({ error: 'Invalid username or password.' });
        const cleanUser = username.trim().toLowerCase();
        if (!cleanUser || !isValidUsername(cleanUser) || !password || password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }

        const db = readDB();
        const storedHash = Object.hasOwn(db, cleanUser) && db[cleanUser].password;
        const pwHash = typeof storedHash === 'string' && storedHash ? storedHash : DUMMY_HASH;
        const pwMatch = await bcrypt.compare(password, pwHash);
        const current = readDB();
        const row = Object.hasOwn(current, cleanUser) ? current[cleanUser] : null;
        const ok = pwMatch && pwHash !== DUMMY_HASH && !!row &&
            !row.suspended && row.createdAt === db[cleanUser].createdAt &&
            (row.passwordVersion || 0) === (db[cleanUser].passwordVersion || 0) &&
            row.password === pwHash;
        if (!ok) return res.status(401).json({ error: 'Invalid username or password.' });

        req.session.regenerate((regenErr) => {
            if (regenErr) {
                console.error('[Manager] login session regenerate failed:', regenErr.message);
                return res.status(503).json({ error: 'Session error. Please try again.' });
            }
            req.session.user = {
                username: cleanUser,
                createdAt: row.createdAt || 0,
                passwordVersion: row.passwordVersion || 0,
                ip: req.ip || req.socket?.remoteAddress || null,
                ua: String(req.headers['user-agent'] || '').slice(0, 200),
                loginAt: Date.now()
            };
            req.session.csrf = crypto.randomBytes(24).toString('hex');
            const prevCookies = [].concat(res.getHeader('set-cookie') || []);
            res.setHeader('set-cookie', prevCookies.filter(c => !String(c).startsWith('av_csrf=')));
            res.cookie('av_csrf', req.session.csrf, {
                secure: secureCookiesEnabled(), httpOnly: false, sameSite: 'lax', path: '/', maxAge: 24 * 60 * 60 * 1000
            });
            req.session.save((saveErr) => {
                if (saveErr) {
                    console.error('[Manager] login session save failed:', saveErr.message);
                    return res.status(503).json({ error: 'Session error. Please try again.' });
                }
                if (req.is('application/json')) return res.json({ ok: true });
                res.redirect('/');
            });
        });
    }));

    app.patch('/api/account/profile', writeLimiter, requireUser, ah(async (req, res) => {
        const { username, createdAt } = req.session.user;
        const name = req.body?.displayName;
        if (typeof name !== 'string' || name.trim().length > 50 || /[\x00-\x1f\x7f]/.test(name)) {
            return res.status(400).json({ error: 'Use up to 50 characters on one line.' });
        }
        const saved = await dbTransaction(db => {
            if (!Object.hasOwn(db, username) || !currentLogin(req.session.user, db) || (db[username].createdAt ?? 0) !== createdAt) throw Error('Account changed');
            db[username].displayName = name.trim();
            db[username].updatedAt = Date.now();
        });
        if (!saved) return res.status(503).json({ error: 'Could not save your profile.' });
        eventHub.notifyUser(username, 'session', { reason: 'profile' });
        res.json({ ok: true, displayName: name.trim() });
    }));

    app.post('/api/account/password', requireUser, loginLimiter, ah(async (req, res) => {
        const { username, createdAt } = req.session.user;
        const { currentPassword, newPassword } = req.body || {};
        if (typeof currentPassword !== 'string' || Buffer.byteLength(currentPassword) > 72 ||
            typeof newPassword !== 'string' || newPassword.length < 6 || Buffer.byteLength(newPassword) > 72) {
            return res.status(400).json({ error: 'Use at least 6 characters and at most 72 UTF-8 bytes.' });
        }
        const snap = readDB();
        const original = Object.hasOwn(snap, username) ? snap[username] : null;
        if (!original || !currentLogin(req.session.user, snap)) {
            return res.status(401).json({ error: 'Session expired. Please sign in again.' });
        }
        if (!await bcrypt.compare(currentPassword, original.password)) {
            return res.status(403).json({ error: 'Current password is incorrect.' });
        }
        if (currentPassword === newPassword) return res.status(400).json({ error: 'Choose a different password.' });
        const hash = await bcrypt.hash(newPassword, 10);
        const version = (original.passwordVersion || 0) + 1;
        let conflict = false;
        const saved = await dbTransaction(db => {
            const row = Object.hasOwn(db, username) ? db[username] : null;
            if (!row || (row.createdAt || 0) !== createdAt || row.password !== original.password || !currentLogin(req.session.user, db)) {
                conflict = true;
                throw Error('Account changed');
            }
            row.password = hash;
            row.passwordVersion = version;
            row.updatedAt = Date.now();
        });
        if (conflict) return res.status(409).json({ error: 'Account changed. Sign in again.' });
        if (!saved) return res.status(503).json({ error: 'Password could not be saved.' });
        auditLog.record('user.password.change', username, { ip: req.ip });
        const oldSessionId = req.sessionID;
        eventHub.disconnectUser(username, { excludeSessionId: oldSessionId });
        const nextUser = {
            ...req.session.user,
            passwordVersion: version,
            ip: req.ip || req.socket?.remoteAddress || null,
            ua: String(req.headers['user-agent'] || '').slice(0, 200)
        };
        req.session.regenerate(regenErr => {
            eventHub.disconnectSession(oldSessionId);
            if (regenErr) return res.json({ ok: true, signInRequired: true });
            req.session.user = nextUser;
            req.session.csrf = crypto.randomBytes(24).toString('hex');
            const prevCookies = [].concat(res.getHeader('set-cookie') || []);
            res.setHeader('set-cookie', prevCookies.filter(c => !String(c).startsWith('av_csrf=')));
            issueCsrfCookie(req, res);
            req.session.save(err => res.json({ ok: true, signInRequired: !!err }));
        });
    }));

    app.post(['/register', '/api/register'], registerLimiter, ah(async (req, res) => {
        const { username, password } = req.body || {};
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }
        if (password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) {
            return res.status(400).json({ error: 'Password must be at least 6 characters and at most 72 UTF-8 bytes.' });
        }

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
        let taken = false, inviteRejected = false, consumedInviteCode = null, createdUser = null, isFirstUser = false, saved = false;
        try {
            await runExclusive(async () => {
                const db = loadDB();
                const oldDir = path.join(SESSION_BASE, cleanUser);
                if (Object.hasOwn(db, cleanUser) || instances.has(cleanUser) || replacingWorkers.has(cleanUser) ||
                    (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length)) { taken = true; return; }
                const firstUser = Object.keys(db).length === 0;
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
                    const matchedDbCode = envOk ? null : findLiveInvite(invite);
                    if (!envOk && !matchedDbCode) { inviteRejected = true; return; }
                    if (matchedDbCode) consumedInviteCode = matchedDbCode;
                }
                const activeInvites = loadInvites();
                const inviteEntry = consumedInviteCode ? activeInvites[consumedInviteCode] : null;
                const rentalDays = (inviteEntry && Number.isInteger(inviteEntry.rentalDays) && inviteEntry.rentalDays > 0) ? inviteEntry.rentalDays : null;
                const rentalExpiresAt = rentalDays ? Date.now() + rentalDays * 24 * 60 * 60 * 1000 : null;

                db[cleanUser] = {
                    password: hashed,
                    createdAt: Date.now(),
                    autoreply: false,
                    antideleteMsg: true,
                    antideleteStatus: true,
                    antiedit: true,
                    autostatus: true,
                    statusReact: true,
                    antiTagStatus: false,
                    antivv: true,
                    presence: 'auto',
                    browserMode: 'android',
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
                createdUser = { createdAt: db[cleanUser].createdAt, isAdmin: !!db[cleanUser].isAdmin };
                isFirstUser = firstUser;
            });
            saved = true;
        } catch (e) {
            console.error('[Manager] Registration transaction failed:', e.message);
        }

        if (!saved) return res.status(500).json({ error: 'Registration failed due to a server error. Please try again.' });
        if (inviteRejected) return res.status(403).json({ error: 'Invalid invite code. Contact the admin to get one.' });
        if (taken) return res.status(409).json({ error: 'Registration failed.' });
        if (!createdUser) return res.status(500).json({ error: 'Registration failed due to a server error. Please try again.' });
        eventHub.notifyAdmins('admin', { reason: 'user-registered', username: cleanUser });

        if (req.is('application/json')) {
            return req.session.regenerate((regenErr) => {
                if (regenErr) return res.status(503).json({ error: 'Session error. Please try again.' });
                req.session.user = {
                    username: cleanUser,
                    createdAt: createdUser.createdAt,
                    passwordVersion: 0,
                    ip: req.ip || req.socket?.remoteAddress || null,
                    ua: String(req.headers['user-agent'] || '').slice(0, 200),
                    loginAt: Date.now()
                };
                req.session.csrf = crypto.randomBytes(24).toString('hex');
                const prevCookies = [].concat(res.getHeader('set-cookie') || []);
                res.setHeader('set-cookie', prevCookies.filter(c => !String(c).startsWith('av_csrf=')));
                res.cookie('av_csrf', req.session.csrf, {
                    secure: secureCookiesEnabled(), httpOnly: false, sameSite: 'lax', path: '/', maxAge: 24 * 60 * 60 * 1000
                });
                req.session.save((saveErr) => {
                    if (saveErr) return res.status(503).json({ error: 'Session error. Please try again.' });
                    res.status(201).json({ ok: true, isAdmin: createdUser.isAdmin, isFirstUser });
                });
            });
        }
        res.redirect('/login');
    }));

    app.get('/logout', (req, res) => res.redirect('/login'));
    app.post('/logout', (req, res) => {
        const sid = req.sessionID;
        req.session.destroy(err => {
            if (err) return res.status(503).json({ error: 'Could not sign out. Try again.' });
            eventHub.disconnectSession(sid);
            clearLoginCookies(res);
            res.redirect('/login');
        });
    });
    app.post('/api/logout', (req, res) => {
        const sid = req.sessionID;
        req.session.destroy(err => {
            if (err) return res.status(503).json({ error: 'Could not sign out. Try again.' });
            eventHub.disconnectSession(sid);
            clearLoginCookies(res);
            res.json({ ok: true });
        });
    });

    app.delete('/api/sessions/:device', writeLimiter, requireUser, ah(async (req, res) => {
        const owner = req.session.user;
        const id = sessionStore.ids().find(key => deviceId(key) === req.params.device);
        const user = id && sessionStore.read(id)?.user;
        if (!user || user.username !== owner.username || !currentLogin(user, readDB())) {
            return res.status(404).json({ error: 'Session not found.' });
        }
        if (id === req.sessionID) return res.status(409).json({ error: 'Use Sign out for this browser.' });
        const failure = await new Promise(resolve => sessionStore.destroy(id, resolve));
        if (failure) return res.status(503).json({ error: 'Could not sign out this device.' });
        eventHub.disconnectSession(id);
        auditLog.record('user.sessions.revoke', owner.username, { ip: req.ip });
        res.json({ ok: true });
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

    app.post('/api/sessions/revoke-all', writeLimiter, requireUser, ah(async (req, res) => {
        const username = req.session.user.username;
        const targets = [];
        for (const id of (sessionStore.ids ? sessionStore.ids() : [])) {
            if (id === req.sessionID) continue;
            const sess = sessionStore.read ? sessionStore.read(id) : null;
            const u = sess && sess.user;
            if (!u || u.username !== username || (u.createdAt || 0) !== req.session.user.createdAt ||
                (u.passwordVersion || 0) !== (req.session.user.passwordVersion || 0)) continue;
            targets.push(id);
        }
        const failure = await new Promise(resolve => sessionStore.destroyMany(targets, resolve));
        if (failure) return res.status(503).json({ error: 'Could not revoke all sessions. Try again.' });
        for (const id of targets) eventHub.disconnectSession(id);
        auditLog.record('user.sessions.revoke-all', username, { ip: req.ip, revoked: targets.length });
        res.json({ status: 'ok', revoked: targets.length });
    }));
}

module.exports = { registerAuthRoutes };
