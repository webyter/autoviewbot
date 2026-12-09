'use strict';
const GROUP_COMMANDS = new Set(['promote','demote','kick','remove','add','mute','unmute','invite','tagall','hidetag','requests','approve','reject','ephemeral','joinmode','addmode','desc','revoke','leave','rules']);
function parseCommand(body, prefix = '.') {
    if (typeof body !== 'string') return null;
    const text = body.trim();
    const pfx = typeof prefix === 'string' && prefix.length ? prefix : '.';
    const matched = text.startsWith(pfx) ? pfx : text.startsWith('.') ? '.' : null;
    if (!matched) return null;
    const bodyClean = text.slice(matched.length).trim();
    const parts = bodyClean.split(/\s+/).filter(Boolean);
    const cmd = (parts.shift() || '').toLowerCase();
    return cmd ? { cmd, parts, bodyClean, prefix: matched } : null;
}
function validPrefix(prefix) {
    return typeof prefix === 'string' && /^[!#$%&*+,.\/:;=?@^_~|\-]{1,3}$/.test(prefix);
}
function parseEmojis(value) {
    const list = value.trim().split(/[\s,]+/).filter(Boolean);
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    if (!list.length || list.length > 10 || list.some(e => e.length > 32 || [...segmenter.segment(e)].length !== 1 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(e))) return null;
    return [...new Set(list)];
}
function commandDeduper(ttl = 300000, capacity = 4096) {
    const seen = new Map();
    return (key, now = Date.now()) => {
        if (!key?.id || !key.remoteJid) return true;
        const id = JSON.stringify([key.remoteJid, key.participant || '', key.id, !!key.fromMe]);
        if (seen.has(id) && now - seen.get(id) < ttl) return false;
        seen.delete(id);
        seen.set(id, now);
        while (seen.size > capacity || (seen.size && now - seen.values().next().value >= ttl)) seen.delete(seen.keys().next().value);
        return true;
    };
}
module.exports = { GROUP_COMMANDS, parseCommand, validPrefix, parseEmojis, commandDeduper };
