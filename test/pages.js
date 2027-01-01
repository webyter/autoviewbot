'use strict';

// Static check: every inline <script> block the server renders must parse.
//
// A dashboard whose script has a syntax error silently loses ALL interactivity
// (toggles, save buttons, QR polling) while still rendering fine — this test
// renders the pages and parses the extracted scripts, so that class of bug
// cannot ship again.

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

let child;
let passed = 0;
let failed = 0;
function t(name, fn) {
    try { fn(); console.log(`  ok ${name}`); passed++; }
    catch (e) { console.error(`  FAIL ${name}: ${e.message}`); failed++; }
}

function extractScripts(html) {
    const out = [];
    const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
        const code = m[1].trim();
        if (code) out.push(code);
    }
    return out;
}

function extractExternalScripts(html) {
    const out = [];
    const re = /<script[^>]*\bsrc="(\/[^"?#]+)(?:\?[^"]*)?"/gi;
    let m;
    while ((m = re.exec(html))) {
        const file = path.join(ROOT, 'public', m[1].replace(/^\/+/, ''));
        if (fs.existsSync(file)) out.push(fs.readFileSync(file, 'utf8'));
    }
    return out;
}

(async () => {
    console.log('\nrendered page scripts (dashboard / admin / login / register)');
    for (const file of ['theme.js', 'no-zoom.js', 'session-api.js', 'app.js', 'admin.js', 'register.js', 'password-toggle.js']) {
        t(`${file} parses`, () => new vm.Script(fs.readFileSync(path.join(ROOT, 'public', file), 'utf8'), { filename: file }));
    }
    for (const file of ['index.html', 'admin.html', 'register.html']) {
        t(`${file} disables mobile zoom`, () => {
            const html = fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');
            assert.ok(/user-scalable=no/.test(html), 'missing user-scalable=no');
            assert.ok(/maximum-scale=1/.test(html), 'missing maximum-scale=1');
            assert.ok(/src="\/no-zoom\.js/.test(html), 'missing /no-zoom.js');
        });
    }
    t('brand.svg is valid CSP-safe SVG', () => {
        const svg = fs.readFileSync(path.join(ROOT, 'public', 'brand.svg'), 'utf8');
        assert.ok(/<svg\b/.test(svg), 'missing <svg>');
        assert.ok(/viewBox="0 0 48 48"/.test(svg), 'missing viewBox="0 0 48 48"');
        assert.ok(!/<style\b/i.test(svg), 'brand.svg must not contain <style> tags');
    });
    t('styles.css blocks pinch zoom via touch-action', () => {
        const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
        assert.ok(/touch-action:\s*pan-x pan-y/.test(css), 'missing touch-action: pan-x pan-y');
        assert.ok(!/touch-action:\s*manipulation/.test(css), 'must not use touch-action: manipulation');
    });
    t('no-zoom.js covers gesture, touch, wheel, and visualViewport', () => {
        const js = fs.readFileSync(path.join(ROOT, 'public', 'no-zoom.js'), 'utf8');
        for (const token of ['gesturestart', 'touchmove', 'wheel', 'visualViewport']) {
            assert.ok(js.includes(token), `no-zoom.js missing ${token}`);
        }
    });

    const PORT = await freePort();
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-page-'));
    child = spawn(process.execPath, [path.join(ROOT, 'autoviewer.js')], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            SESSION_DIR: sessionDir,
            NODE_ENV: 'development',
            COOKIE_SECURE: 'false',
            ADMIN_USERNAMES: '',
            CONFIG_ENV_FILES: path.join(sessionDir, 'missing.env')
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    let base = null;
    for (let i = 0; i < 60; i++) {
        await wait(250);
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/health`);
            if (r.ok) { base = `http://127.0.0.1:${PORT}`; break; }
        } catch {}
    }
    if (!base) {
        child.kill('SIGKILL');
        console.error('  FAIL server did not start');
        process.exit(1);
    }

    const fetchPage = async (path) => {
        const r = await fetch(base + path, { redirect: 'manual' });
        return { status: r.status, headers: r.headers, html: await r.text() };
    };

    // Every Set-Cookie header, as name=value pairs. The old pages embedded the
    // CSRF token in HTML; it now arrives as an `av_csrf` cookie, and the
    // session cookie has to travel with it or the token won't match.
    const setCookies = (res) => (typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : String(res.headers.get('set-cookie') || '').split(/,\s*(?=[^;,\s]+=)/));
    const jar = (res) => setCookies(res).map((c) => c.split(';')[0]).join('; ');
    const csrfOf = (res) => {
        for (const c of setCookies(res)) {
            const m = c.match(/^av_csrf=([^;]*)/);
            if (m) return decodeURIComponent(m[1]);
        }
        return '';
    };

    // The static frontend folds /login into the shared sign-in screen on /.
    const loginHead = await fetchPage('/login');
    t('/login redirects to /', () => {
        assert.ok([301, 302, 303, 307, 308].includes(loginHead.status), `expected a redirect (got ${loginHead.status})`);
        assert.strictEqual(loginHead.headers.get('location'), '/');
    });

    for (const p of ['/register', '/']) {
        const { status, html } = await fetchPage(p);
        t(`${p} renders`, () => {
            assert.strictEqual(status, 200, `page must render (got ${status})`);
            assert.ok(html.length > 100, 'page must render');
        });
        t(`${p} inline scripts parse`, () => {
            // A static page may carry no inline script at all (app.js and
            // register.js load by src) — but any inline script that exists
            // must parse, or the page silently loses interactivity.
            for (const code of extractScripts(html)) {
                new vm.Script(code, { filename: `${p}-inline.js` });
            }
        });
    }

    // Register (first account becomes admin), then log in.
    const regPage = await fetchPage('/register');
    let cookie = jar(regPage);
    let csrf = csrfOf(regPage);
    await fetch(base + '/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ username: 'pageadmin', password: 'Passw0rd123', _csrf: csrf }),
        redirect: 'manual'
    });

    const loginPage = await fetchPage('/login');
    cookie = jar(loginPage);
    csrf = csrfOf(loginPage);
    const loginRes = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ username: 'pageadmin', password: 'Passw0rd123', _csrf: csrf }),
        redirect: 'manual'
    });
    assert.ok([302, 303].includes(loginRes.status), `login must redirect (got ${loginRes.status})`);
    const authCookie = jar(loginRes);
    assert.ok(authCookie, 'login must set a session cookie');

    for (const p of ['/', '/admin']) {
        const r = await fetch(base + p, { headers: { cookie: authCookie }, redirect: 'manual' });
        const html = await r.text();
        t(`${p} renders and inline scripts parse`, () => {
            assert.ok(r.status === 200, `page must render (got ${r.status})`);
            for (const code of extractScripts(html)) {
                new vm.Script(code, { filename: `${p}-inline.js` });
            }
        });
        t(`${p} has no dangling function calls`, () => {
            // Helpers that were removed in earlier rounds must not be called
            // from inline or external page scripts.
            const scripts = [...extractScripts(html), ...extractExternalScripts(html)].join('\n');
            const removed = ['loadKeys', 'loadWebhooks', 'buildLocalTools', 'runLocalTool', 'fireWebhook'];
            for (const name of removed) {
                assert.ok(!new RegExp(`\\b${name}\\s*\\(`).test(scripts), `page still calls removed helper "${name}()"`);
            }
        });
    }

    child.kill('SIGTERM');
    await wait(500);
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(sessionDir, { recursive: true, force: true });

    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
})();

// Never leave a server behind, whatever happens (an orphaned manager keeps
// port 3000 and fights the real service).
process.on('exit', () => { if (child && child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch {} } });
