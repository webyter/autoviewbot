'use strict';

const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { trustProxy, secureCookiesEnabled, isRenderWeb } = require('../proxy-config');
const { FileSessionStore, webSessionDirectory } = require('../session-store');

const RESERVED_USERNAMES = new Set(['constructor', 'prototype', '__proto__', 'tostring', 'valueof']);
const ALLOWED_PRESENCE = new Set(['auto', 'none', 'off', 'online', 'typing', 'recording']);
const ALLOWED_BROWSER_MODES = new Set(['android', 'web']);

function isValidUsername(u) {
    return typeof u === 'string' && /^[a-z0-9]{2,20}$/.test(u) && !RESERVED_USERNAMES.has(u);
}

function currentLogin(user, db) {
    if (!user || !Object.hasOwn(db, user.username)) return false;
    const row = db[user.username];
    return !row.suspended && (row.createdAt || 0) === (user.createdAt || 0) &&
        (row.passwordVersion || 0) === (user.passwordVersion || 0);
}

function handsOutCsrf(req) {
    return ['/', '/index.html', '/login', '/register', '/register.html', '/admin', '/admin.html', '/api/csrf'].includes(req.path);
}

function issueCsrfCookie(req, res) {
    res.cookie('av_csrf', req.session.csrf, {
        secure: secureCookiesEnabled(), httpOnly: false, sameSite: 'lax',
        path: '/', maxAge: 24 * 60 * 60 * 1000
    });
}

function clearLoginCookies(res) {
    const options = { path: '/', sameSite: 'lax', secure: secureCookiesEnabled() };
    res.clearCookie('connect.sid', { ...options, httpOnly: true });
    res.clearCookie('av_csrf', options);
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function resolveSessionSecret(SESSION_BASE) {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    let effectiveSecret;
    const secretFile = path.join(SESSION_BASE, '.session_secret');
    try {
        if (fs.existsSync(secretFile)) effectiveSecret = fs.readFileSync(secretFile, 'utf8').trim();
        if (!effectiveSecret) {
            effectiveSecret = crypto.randomBytes(32).toString('hex');
            try { fs.writeFileSync(secretFile, effectiveSecret); }
            catch { effectiveSecret = crypto.randomBytes(32).toString('hex'); }
        }
    } catch { effectiveSecret = crypto.randomBytes(32).toString('hex'); }
    if (process.env.NODE_ENV === 'production') {
        console.warn('[Manager] ⚠️ SESSION_SECRET not set in production — using generated secret persisted to SESSION_DIR/.session_secret (survives restarts on a persistent disk). Set SESSION_SECRET explicitly for multi-instance deployments.');
    } else {
        console.warn('[Manager] ⚠️ WARNING: Using generated session secret. Set SESSION_SECRET for production persistence.');
    }
    return effectiveSecret;
}

function configureSecurity(app, { SESSION_BASE, readDB }) {
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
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
        if (secureCookiesEnabled()) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        next();
    });

    app.set('trust proxy', trustProxy());
    if (isRenderWeb() && (!trustProxy() || !secureCookiesEnabled())) {
        console.warn('[Manager] Render web service: set TRUST_PROXY=1 and COOKIE_SECURE=true in the Render Environment dashboard.');
    }

    const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: { error: 'Too many login attempts, try later.' }, standardHeaders: true, legacyHeaders: false });
    const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: { error: 'Too many registrations, try later.' }, standardHeaders: true, legacyHeaders: false });
    const csrfLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, message: { error: 'Too many session requests, try again shortly.' }, standardHeaders: true, legacyHeaders: false });
    const statusLimiter = rateLimit({ windowMs: 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false });
    const writeLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 60,
        standardHeaders: true,
        legacyHeaders: false,
        message: { status: 'error', message: 'Too many changes — slow down a little.' }
    });

    app.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        next();
    });

    app.use(express.urlencoded({ extended: true, limit: '1mb' }));
    app.use(express.json({ limit: '1mb' }));

    const effectiveSecret = resolveSessionSecret(SESSION_BASE);
    const sessionStore = new FileSessionStore({
        dir: webSessionDirectory(SESSION_BASE),
        ttl: 24 * 60 * 60 * 1000
    });

    app.use(session({
        store: sessionStore,
        secret: effectiveSecret,
        resave: false,
        saveUninitialized: false,
        cookie: {
            secure: secureCookiesEnabled(),
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 24 * 60 * 60 * 1000
        }
    }));

    app.use((req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
            if (req.method !== 'GET' || !handsOutCsrf(req)) return next();
            if (req.path === '/api/csrf' && secureCookiesEnabled() && !req.secure) {
                return res.status(503).json({
                    code: 'COOKIE_TLS_REQUIRED',
                    error: isRenderWeb()
                        ? 'Render HTTPS is not recognized. Set TRUST_PROXY=1 and COOKIE_SECURE=true in the Render Environment dashboard, then redeploy.'
                        : 'Secure session cookies require HTTPS. Check the reverse-proxy TLS and TRUST_PROXY configuration.'
                });
            }
            if (req.session.csrf) { issueCsrfCookie(req, res); return next(); }
            return csrfLimiter(req, res, () => {
                req.session.csrf = crypto.randomBytes(24).toString('hex');
                req.session.save(err => {
                    if (err) return res.status(503).json({ error: 'Could not initialize your session. Try again.' });
                    issueCsrfCookie(req, res);
                    next();
                });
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

    function sessionContext(req) {
        return crypto.createHmac('sha256', effectiveSecret)
            .update('csrf-context:' + req.sessionID).digest('hex');
    }

    function deviceId(id) {
        return crypto.createHmac('sha256', effectiveSecret)
            .update('dashboard-device:' + id).digest('hex');
    }

    app.use('/api', (req, res, next) => {
        const expected = req.get('X-Session-Context');
        if (req.method === 'GET' && expected && expected !== sessionContext(req)) {
            return res.status(401).json({ error: 'Your session changed. Reload this page.' });
        }
        next();
    });

    function requireUser(req, res, next) {
        if (!req.session.user) {
            if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Not authenticated.' });
            return res.redirect('/login');
        }
        let db;
        try { db = readDB(); }
        catch (e) {
            console.error('[Manager] requireUser DB error:', e.message);
            if (req.path.startsWith('/api')) return res.status(503).json({ status: 'error', message: 'Service temporarily unavailable.' });
            return res.status(503).send('Service temporarily unavailable.');
        }
        if (!Object.hasOwn(db, req.session.user.username)) {
            req.session.destroy();
            if (req.path.startsWith('/api')) return res.status(401).json({ status: 'error', message: 'Not authenticated.' });
            return res.redirect('/login');
        }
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
        catch (e) {
            console.error('[Manager] requireAdmin DB error:', e.message);
            if (req.path.startsWith('/api')) return res.status(503).json({ status: 'error', message: 'Service temporarily unavailable.' });
            return res.status(503).send('Service temporarily unavailable.');
        }
        if (!Object.hasOwn(db, req.session.user.username) || !db[req.session.user.username]?.isAdmin) {
            if (req.path.startsWith('/api')) return res.status(403).json({ status: 'error', message: 'Forbidden.' });
            return res.status(403).send('Forbidden');
        }
        next();
    }

    return {
        sessionStore,
        loginLimiter,
        registerLimiter,
        statusLimiter,
        writeLimiter,
        sessionContext,
        deviceId,
        currentLogin,
        requireUser,
        requireAdmin,
        issueCsrfCookie,
        clearLoginCookies,
        ah,
        isValidUsername
    };
}

module.exports = {
    configureSecurity,
    ALLOWED_PRESENCE,
    ALLOWED_BROWSER_MODES,
    isValidUsername,
    currentLogin
};
