'use strict';
const { extractMedia, mediaKeyToBytes } = require('./media');

function normalizeJid(jid) {
    if (!jid) return '';
    const [user, server] = String(jid).split('@');
    return server ? `${user.split(':')[0]}@${server === 'c.us' ? 's.whatsapp.net' : server}` : user;
}

function hasMediaKey(message) {
    const media = extractMedia(message?.message).media;
    const key = mediaKeyToBytes(media?.mediaKey);
    return (Buffer.isBuffer(key) || key instanceof Uint8Array) && key.length === 32;
}

function isEmptyOrMediaStub(message) {
    const body = message?.message;
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) return true;
    return Boolean(extractMedia(body).media);
}

// A quoted view-once stub may omit the encryption key or arrive empty. Ask our
// primary phone for the original through Baileys' supported placeholder resend API.
async function requestOriginal(sock, source, timeoutMs, allowedChats) {
    if (!isEmptyOrMediaStub(source) || hasMediaKey(source)) return source;
    const unavailable = () => Object.assign(new Error('WhatsApp did not supply the media encryption key. The primary phone did not return a recoverable original; this quoted view-once message cannot be downloaded.'), { code: 'MEDIA_KEY_UNAVAILABLE' });
    if (!source.key?.id || !sock.ev?.on || !sock.ev?.off || typeof sock.requestPlaceholderResend !== 'function') throw unavailable();
    const expected = new Set((allowedChats || [source.key.remoteJid]).filter(Boolean).map(normalizeJid));
    let listener, closeListener, timer;
    try {
        return await new Promise((resolve, reject) => {
            listener = ({ messages = [] }) => {
                const original = messages.find(m => {
                    if (m.key?.id !== source.key.id || !hasMediaKey(m)) return false;
                    if (expected.size === 0) return true;
                    const candidates = [m.key?.remoteJid, m.key?.remoteJidAlt].filter(Boolean).map(normalizeJid);
                    return candidates.some(c => expected.has(c));
                });
                if (original) resolve(original);
            };
            closeListener = ({ connection }) => { if (connection === 'close') reject(unavailable()); };
            sock.ev.on('messages.upsert', listener);
            sock.ev.on('connection.update', closeListener);
            timer = setTimeout(() => reject(unavailable()), timeoutMs);
            Promise.resolve().then(() => sock.requestPlaceholderResend(source.key, source))
                .catch(reject);
        });
    } finally {
        clearTimeout(timer);
        sock.ev.off('messages.upsert', listener);
        if (closeListener) sock.ev.off('connection.update', closeListener);
    }
}

module.exports = async function resolveQuotedMedia(sock, source, timeoutMs = 15000) {
    if (!isEmptyOrMediaStub(source) || hasMediaKey(source)) return source;
    const chat = source.key?.remoteJid || '';
    // Participant belongs to group/broadcast message keys, not private chat
    // keys. Quoting a message includes its author even in a private chat.
    if (source.key?.participant && /@(lid|s\.whatsapp\.net)$/.test(chat)) {
        const key = { ...source.key };
        delete key.participant;
        source = { ...source, key };
    }
    try {
        return await requestOriginal(sock, source, timeoutMs, [chat]);
    } catch (err) {
        if (err.code !== 'MEDIA_KEY_UNAVAILABLE' || !chat.endsWith('@lid')) throw err;
        const lookup = sock.signalRepository?.lidMapping?.getPNForLID;
        if (!lookup) throw err;
        const pn = await lookup.call(sock.signalRepository.lidMapping, chat);
        if (!pn || !pn.endsWith('@s.whatsapp.net')) throw err;
        return requestOriginal(sock, { ...source, key: { ...source.key, remoteJid: pn } }, timeoutMs, [chat, pn]);
    }
};
