'use strict';
const GROUP_COMMANDS = new Set(['promote','demote','kick','remove','add','mute','unmute','invite','tagall','hidetag','requests','approve','reject','ephemeral','joinmode','addmode','desc','revoke','leave','rules']);
// The worker unwraps message envelopes before dispatch. Keep history filtering,
// live command recognition and reply/mention targeting on the same content.
function commandContent(message) {
    if (typeof message?.conversation === 'string' && message.conversation.trim()) {
        return { text: message.conversation.trim(), context: {} };
    }
    for (const content of [message?.extendedTextMessage, message?.imageMessage,
        message?.videoMessage, message?.documentMessage]) {
        const text = content?.text || content?.caption;
        if (typeof text === 'string' && text.trim()) {
            return { text: text.trim(), context: content.contextInfo || {} };
        }
    }
    return { text: '', context: message?.extendedTextMessage?.contextInfo || {} };
}
function hasCommandPrefix(body, prefix = '.') {
    if (typeof body !== 'string') return false;
    const text = body.replace(/^[\s\u200b\u200e\u200f]+/u, '');
    return text.startsWith('.') || !!(prefix && text.startsWith(prefix));
}
function parseCommand(body, prefix = '.') {
    if (typeof body !== 'string') return null;
    // Copied WhatsApp text can contain direction marks or zero-width spaces.
    // Clean the command boundary only, preserving emoji and text in arguments.
    const text = body.replace(/^[\s\u200b\u200e\u200f]+/u, '').trimEnd();
    const pfx = typeof prefix === 'string' && prefix.length ? prefix : '.';
    const matched = text.startsWith(pfx) ? pfx : text.startsWith('.') ? '.' : null;
    if (!matched) return null;
    const bodyClean = text.slice(matched.length).replace(/^[\s\u200b\u200e\u200f]+/u, '').trimEnd();
    const parts = bodyClean.split(/\s+/).filter(Boolean);
    const cmd = (parts.shift() || '').replace(/[\u200b\u200e\u200f]+$/u, '').toLowerCase();
    // Ellipses, decimal numbers and punctuation-only messages aren't commands.
    if (!/^(?:[a-z][a-z0-9]*|8ball)$/.test(cmd)) return null;
    return { cmd, parts, bodyClean, prefix: matched };
}
function validPrefix(prefix) {
    return typeof prefix === 'string' && /^[!#$%&*+,./:;=?@^_~|-]{1,3}$/.test(prefix);
}
function parseEmojis(value) {
    if (typeof value !== 'string' || value.length > 500) return null;
    const list = value.trim().split(/[\s,]+/).filter(Boolean);
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    if (!list.length || list.length > 10 || list.some(e => e.length > 32 || [...segmenter.segment(e)].length !== 1 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(e))) return null;
    return [...new Set(list)];
}
function isSingleEmoji(text) {
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 32) return false;
    const parsed = parseEmojis(trimmed);
    return Array.isArray(parsed) && parsed.length === 1 && parsed[0] === trimmed;
}
function commandDeduper(ttl = 300000, capacity = 4096) {
    const seen = new Map();
    return (key, now = Date.now()) => {
        if (!key?.id || !key.remoteJid) return true;
        // A linked phone can replay its own group message with a phone
        // participant instead of a LID. The sender is already known in that case.
        const id = JSON.stringify([key.remoteJid, key.fromMe ? '' : key.participant || '', key.id, !!key.fromMe]);
        if (seen.has(id) && now - seen.get(id) < ttl) return false;
        seen.delete(id);
        seen.set(id, now);
        while (seen.size > capacity || (seen.size && now - seen.values().next().value >= ttl)) seen.delete(seen.keys().next().value);
        return true;
    };
}
module.exports = { hasCommandPrefix, GROUP_COMMANDS, commandContent, parseCommand, validPrefix, parseEmojis, isSingleEmoji, commandDeduper };
