'use strict';

const { commandContent, parseCommand } = require('../command-parser');
const { downloadMediaToFile, extractMedia } = require('../media');

// Unwrap view-once/ephemeral/edited wrappers so inner media/text is reachable.
function unwrapContent(msg) {
    let m = msg;
    for (let i = 0; m && i < 8; i++) {
        if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
        else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
        else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
        else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
        else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
        else if (m.editedMessage?.message) m = m.editedMessage.message;
        else if (m.groupMentionedMessage?.message) m = m.groupMentionedMessage.message;
        else if (m.associatedChildMessage?.message) m = m.associatedChildMessage.message;
        else break;
    }
    return m;
}

function mediaSigPart(media, fallbackField = 'fileLength') {
    const mk = media?.mediaKey;
    if (Buffer.isBuffer(mk) || mk instanceof Uint8Array) return Buffer.from(mk).toString('base64');
    if (typeof mk === 'string' && mk) return mk;
    return media?.url || media?.[fallbackField] || '';
}

function msgSignature(msg) {
    const c = unwrapContent(msg.message) || {};
    if (c.imageMessage) return 'img:' + mediaSigPart(c.imageMessage);
    if (c.videoMessage) return 'vid:' + mediaSigPart(c.videoMessage);
    if (c.ptvMessage) return 'ptv:' + mediaSigPart(c.ptvMessage);
    if (c.audioMessage) return 'aud:' + mediaSigPart(c.audioMessage);
    if (c.documentMessage) return 'doc:' + mediaSigPart(c.documentMessage, 'fileName');
    if (c.stickerMessage) return 'stk:' + mediaSigPart(c.stickerMessage, 'url');
    return 'txt:' + (c.conversation || c.extendedTextMessage?.text || c.conversationMessage?.message || '');
}

function createAuthorResolver(loadBaileys, lidPnCache) {
    return async function resolveAuthorJid(sock, key) {
        try {
            const { isLidUser, isPnUser, jidNormalizedUser } = await loadBaileys();
            const isGroupKey = String(key.remoteJid || '').endsWith('@g.us');
            const safeRemoteAlt = !isGroupKey && key.remoteJidAlt && key.remoteJidAlt !== 'status@broadcast' ? key.remoteJidAlt : null;
            let author = key.participant || (key.remoteJid && key.remoteJid !== 'status@broadcast' && !isGroupKey ? key.remoteJid : null);
            if (!author && key.participantAlt) author = key.participantAlt;
            if (!author && safeRemoteAlt) author = safeRemoteAlt;
            if (!author) return null;
            const normAuthor = jidNormalizedUser(author);
            const alt = key.participantAlt || safeRemoteAlt;
            if (isLidUser(normAuthor)) {
                if (alt && isPnUser(alt)) {
                    const norm = jidNormalizedUser(alt);
                    lidPnCache.set(normAuthor, norm);
                    if (lidPnCache.size > 500) lidPnCache.delete(lidPnCache.keys().next().value);
                    return norm;
                }
                if (lidPnCache.has(normAuthor)) return lidPnCache.get(normAuthor);
                if (sock.signalRepository?.lidMapping?.getPNForLID) {
                    const res = await sock.signalRepository.lidMapping.getPNForLID(normAuthor);
                    if (res) {
                        const norm = jidNormalizedUser(res);
                        lidPnCache.set(normAuthor, norm);
                        if (lidPnCache.size > 500) lidPnCache.delete(lidPnCache.keys().next().value);
                        return norm;
                    }
                }
                return null;
            }
            return normAuthor;
        } catch { return null; }
    };
}

async function prepareRecoveredContent(sock, oldMsg, displayJid, isStatus, loadBaileys, log = console) {
    const content = unwrapContent(oldMsg.message) || {};
    const who = displayJid ? displayJid.split('@')[0] : 'unknown';
    const mentions = displayJid ? [displayJid] : undefined;
    const mediaType = content.imageMessage ? 'image'
        : (content.videoMessage || content.ptvMessage) ? 'video'
        : content.audioMessage ? 'audio'
        : content.stickerMessage ? 'sticker'
        : content.documentMessage ? 'document'
        : null;
    if (mediaType) {
        const ex = extractMedia(oldMsg.message);
        const protoKey = ex.protoKey || (content.ptvMessage ? 'ptvMessage' : `${mediaType}Message`);
        const BaileysMod = await loadBaileys();
        let file = null;
        try {
            file = await downloadMediaToFile(sock, BaileysMod, {
                key: oldMsg.key,
                media: ex.media || content[protoKey],
                protoKey,
                timeoutMs: 15000
            });
            const msg = { [mediaType]: { url: file.path } };
            if (mediaType === 'image' || mediaType === 'video') {
                const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || content.ptvMessage?.caption || '';
                msg.caption = (isStatus ? `📌 *Recovered status* from @${who}` : '') + (origCaption ? (isStatus ? '\n' : '') + origCaption : '');
                if (mentions) msg.mentions = mentions;
            } else if (mediaType === 'audio') {
                msg.mimetype = content.audioMessage?.mimetype || 'audio/mpeg';
                msg.ptt = !!content.audioMessage?.ptt;
            } else if (mediaType === 'document') {
                msg.mimetype = content.documentMessage?.mimetype || 'application/octet-stream';
                msg.fileName = content.documentMessage?.fileName || 'recovered';
            }
            return { msg, cleanup: () => file?.cleanup?.() };
        } catch (downloadErr) {
            log.error(`[Anti-Delete] Media download failed for ${who}:`, downloadErr.message);
            const rawMedia = ex.media || content[protoKey] || {};
            const thumb = rawMedia.jpegThumbnail;
            if (thumb && (mediaType === 'image' || mediaType === 'video')) {
                const thumbBuf = Buffer.isBuffer(thumb) ? thumb : (thumb instanceof Uint8Array ? Buffer.from(thumb) : (typeof thumb === 'string' ? Buffer.from(thumb, 'base64') : null));
                if (thumbBuf && thumbBuf.length > 0) {
                    const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || content.ptvMessage?.caption || '';
                    const caption = `📌 *Recovered ${isStatus ? 'status' : 'media'} (preview)* from @${who}\n_(Full media was already removed from WhatsApp servers)_` + (origCaption ? `\n\n${origCaption}` : '');
                    return { msg: { image: thumbBuf, caption, mentions }, cleanup: null };
                }
            }
            const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || content.ptvMessage?.caption || content.documentMessage?.caption || '';
            if (origCaption) {
                return { msg: { text: `📌 *Recovered ${isStatus ? 'status' : 'message'} (caption)* from @${who}\n\n${origCaption}`, mentions }, cleanup: null };
            }
            return { raw: oldMsg, cleanup: null };
        }
    }
    const txt = content.conversation || content.extendedTextMessage?.text || content.conversationMessage?.message || '';
    if (txt) {
        const msg = { text: (isStatus ? `📌 *Recovered status* from @${who}\n\n` : '') + txt };
        if (mentions) msg.mentions = mentions;
        return { msg, cleanup: null };
    }
    return { raw: oldMsg, cleanup: null };
}

function filterAppendBatch(messages, commandPrefix) {
    const nowSec = Math.floor(Date.now() / 1000);
    const ageOf = (m) => {
        const ts = typeof m.messageTimestamp?.toNumber === 'function' ? m.messageTimestamp.toNumber() : Number(m.messageTimestamp || 0);
        return ts > 0 ? Math.abs(nowSec - ts) : Infinity;
    };
    const statusMsgs = messages.filter(m => m.key?.remoteJid === 'status@broadcast' && ageOf(m) <= 24 * 60 * 60);
    const recentCommands = [];
    const otherMsgs = messages.filter(m => {
        if (!m.key || m.key.remoteJid === 'status@broadcast') return false;
        if (m.key.isViewOnce === true && !m.message) return ageOf(m) <= 15 * 60;
        const unwrapped = unwrapContent(m.message);
        const { text } = commandContent(unwrapped);
        if (parseCommand(text, commandPrefix)) {
            if (m.key.fromMe === true && ageOf(m) <= 120) recentCommands.push(m);
            return false;
        }
        const protoMsg = unwrapped?.protocolMessage || m.message?.protocolMessage;
        if (protoMsg && (protoMsg.type === 0 || protoMsg.type === 'REVOKE')) return ageOf(m) <= 6 * 60 * 60;
        return ageOf(m) <= 15 * 60;
    }).slice(-100);
    const keep = new Set([...statusMsgs, ...otherMsgs, ...recentCommands.slice(-100)]);
    return messages.filter(m => keep.has(m));
}

module.exports = {
    unwrapContent,
    mediaSigPart,
    msgSignature,
    createAuthorResolver,
    prepareRecoveredContent,
    filterAppendBatch
};
