'use strict';

function retryAfterMs(value, now = Date.now()) {
    if (value == null || value === '') return 0;
    const raw = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Number(raw) * 1000);
    const date = Date.parse(raw);
    return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
function rateLimitDelay(attempt, retryAfter, random = Math.random, now = Date.now()) {
    const base = Math.min(900000, 60000 * 2 ** Math.min(4, Math.max(0, attempt - 1)));
    // Only positive jitter: do not retry earlier than the minimum backoff.
    const jittered = Math.min(900000, Math.round(base * (1 + Math.max(0, Math.min(1, random())) * 0.25)));
    return Math.max(jittered, retryAfterMs(retryAfter, now));
}
module.exports = { retryAfterMs, rateLimitDelay };
