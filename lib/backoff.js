'use strict';

const MAX_RETRY_AFTER_MS = 60 * 60 * 1000; // 1 hour ceiling against malformed/far-future headers

function retryAfterMs(value, now = Date.now()) {
    if (value == null || value === '') return 0;
    const raw = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(raw)) {
        const ms = Number(raw) * 1000;
        return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : MAX_RETRY_AFTER_MS;
    }
    const date = Date.parse(raw);
    return Number.isFinite(date) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now)) : 0;
}
function rateLimitDelay(attempt, retryAfter, random = Math.random, now = Date.now()) {
    const base = Math.min(900000, 60000 * 2 ** Math.min(4, Math.max(0, attempt - 1)));
    // Only positive jitter: do not retry earlier than the minimum backoff.
    const jittered = Math.min(900000, Math.round(base * (1 + Math.max(0, Math.min(1, random())) * 0.25)));
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(jittered, retryAfterMs(retryAfter, now)));
}
module.exports = { retryAfterMs, rateLimitDelay, MAX_RETRY_AFTER_MS };
