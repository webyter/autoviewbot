'use strict';

function isRenderWeb(env = process.env) {
    return env.RENDER === 'true' && env.RENDER_SERVICE_TYPE === 'web';
}

function trustProxy(env = process.env) {
    const setting = String(env.TRUST_PROXY || '').trim();
    if (!setting) return isRenderWeb(env) ? 1 : false;
    // Explicit operator configuration always wins, including 0.
    return /^[1-9]\d*$/.test(setting) && Number.isSafeInteger(Number(setting))
        ? Number(setting) : false;
}

function secureCookiesEnabled(env = process.env) {
    const setting = String(env.COOKIE_SECURE || '').trim().toLowerCase();
    if (setting === 'true') return true;
    if (setting === 'false') return false;
    return isRenderWeb(env) || env.NODE_ENV === 'production';
}
module.exports = { isRenderWeb, trustProxy, secureCookiesEnabled };
