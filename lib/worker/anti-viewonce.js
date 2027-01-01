'use strict';

const { unwrapContent } = require('./message-utils');
const { downloadMediaToFile, mediaKeyToBytes } = require('../media');

const VO_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const ENVELOPE_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage', 'groupMentionedMessage', 'editedMessage', 'associatedChildMessage'];
const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage'];

function findViewOnce(msg, depth = 0) {
    if (!msg || depth > 8) return null;
    for (const w of VO_WRAPPERS) {
        if (msg[w]?.message) return msg[w].message;
    }
    for (const w of ENVELOPE_WRAPPERS) {
        if (msg[w]?.message) {
            const nested = findViewOnce(msg[w].message, depth + 1);
            if (nested) return nested;
        }
    }
    return null;
}

function shouldAutoRevealViewOnce(jid, userSettings = {}) {
    if (!userSettings?.antivv) return false;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return false;
    if (jid.endsWith('@g.us')) {
        const overrides = userSettings.antivvGroupOverrides;
        if (overrides && typeof overrides === 'object' && Object.prototype.hasOwnProperty.call(overrides, jid) && typeof overrides[jid] === 'boolean') {
            return overrides[jid];
        }
        return userSettings.antivvGroups !== false;
    }
    return userSettings.antivvDm !== false;
}

function hasViewOncePayload(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (findViewOnce(msg)) return true;
    const inner = unwrapContent(msg) || msg;
    return MEDIA_TYPES.some(t => inner?.[t]?.viewOnce === true);
}

function isViewOnceTarget(quotedMsg, cachedRecord) {
    if (cachedRecord?.key?.isViewOnce === true) return true;
    return hasViewOncePayload(quotedMsg) || hasViewOncePayload(cachedRecord?.message);
}

async function handleAntiViewOnce({
    sock, m, jid, rawMessage, state, userSettings, ownerJid,
    jidNormalizedUser, resolveAuthorJid, acceptAntiVV, acceptAntiVVNotice,
    loadBaileys, log = console
}) {
    if (m.key.fromMe || !shouldAutoRevealViewOnce(jid, userSettings)) return;
    try {
        const vo = findViewOnce(rawMessage);
        const isViewOnceFlag = Boolean(m.message && MEDIA_TYPES.some(t => m.message[t]?.viewOnce));
        const keySaysViewOnce = m.key?.isViewOnce === true;
        if (!vo && !isViewOnceFlag && !keySaysViewOnce) return;

        const innerVo = vo ? (unwrapContent(vo) || vo) : (m.message || {});
        const vType = MEDIA_TYPES.find(t => innerVo[t]);
        const targetOwner = ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
        if (!targetOwner) {
            log.error('[AntiVV] No owner or admin JID available');
            return;
        }

        const senderRaw = m.key.participant || jid || '';
        const senderPn = await resolveAuthorJid(sock, m.key).catch(() => null);
        const senderNum = (senderPn || senderRaw || '').split('@')[0] || 'unknown';
        const chatLabel = jid.endsWith('@g.us') ? `Group ${jid.split('@')[0]}` : 'DM';
        const attr = `Auto View-Once from ${senderNum} (${chatLabel})`;
        const media = vType ? innerVo[vType] : null;
        const keyBytes = media ? mediaKeyToBytes(media.mediaKey) : null;
        const hasValidKey = Boolean((Buffer.isBuffer(keyBytes) || keyBytes instanceof Uint8Array) && keyBytes.length === 32);

        const sendThumbFallback = async (reason) => {
            const thumb = media?.jpegThumbnail;
            if (!thumb || (vType !== 'imageMessage' && vType !== 'videoMessage' && vType !== 'ptvMessage')) return false;
            const thumbBuf = Buffer.isBuffer(thumb)
                ? thumb
                : (thumb instanceof Uint8Array ? Buffer.from(thumb) : (typeof thumb === 'string' ? Buffer.from(thumb, 'base64') : null));
            if (!thumbBuf || !thumbBuf.length) return false;
            const caption = `${attr} (preview)\n_(${reason})_` + (media?.caption ? `\n\n${media.caption}` : '');
            await sock.sendMessage(targetOwner, { image: thumbBuf, caption });
            return true;
        };

        if (!vType || !hasValidKey) {
            // Dedup the unavailable notice separately so a later keyed retry/PDO can still reveal.
            if (!acceptAntiVVNotice(m.key)) return;
            log.warn('[AntiVV] View-once withheld by WhatsApp:', {
                id: m.key?.id,
                from: senderNum,
                chat: jid,
                hasRaw: Boolean(rawMessage),
                rawKeys: rawMessage ? Object.keys(rawMessage) : [],
                stubType: m.messageStubType,
                stubParams: m.messageStubParameters,
                vType: vType || null,
                mediaKeyLen: keyBytes?.length || 0,
                hasUrl: Boolean(media?.url),
                hasDirectPath: Boolean(media?.directPath)
            });
            try {
                const sentThumb = await sendThumbFallback('WhatsApp withheld full view-once media from linked devices');
                if (!sentThumb) {
                    await sock.sendMessage(targetOwner, {
                        text: `🔒 *Auto View-Once*\n\nView-once from ${senderNum} (${chatLabel}) could not be revealed because WhatsApp withheld the media from linked devices. Open it on your phone.`
                    });
                }
            } catch (err) {
                log.error(`[AntiVV] Notice send error to ${targetOwner}:`, err.message);
            }
            return;
        }

        if (!acceptAntiVV(m.key)) return;
        const BaileysMod = await loadBaileys();
        let file = null;
        try {
            file = await downloadMediaToFile(sock, BaileysMod, {
                key: m.key,
                media,
                protoKey: vType,
                timeoutMs: 20000
            });
        } catch (e) {
            log.error('[AntiVV] Failed to download view-once media:', e.message);
            try {
                const sentThumb = await sendThumbFallback('Full view-once media could not be downloaded');
                if (!sentThumb) {
                    await sock.sendMessage(targetOwner, {
                        text: `🔒 *Auto View-Once*\n\nCould not download view-once media from ${senderNum} (${chatLabel}).`
                    });
                }
            } catch (err) {
                log.error(`[AntiVV] Fallback send error to ${targetOwner}:`, err.message);
            }
            return;
        }

        try {
            if (vType === 'imageMessage') {
                await sock.sendMessage(targetOwner, { image: { url: file.path }, caption: media?.caption ? `${attr}\n\n${media.caption}` : attr });
            } else if (vType === 'videoMessage' || vType === 'ptvMessage') {
                await sock.sendMessage(targetOwner, { video: { url: file.path }, caption: media?.caption ? `${attr}\n\n${media.caption}` : attr });
            } else if (vType === 'audioMessage') {
                await sock.sendMessage(targetOwner, { audio: { url: file.path }, mimetype: media?.mimetype || 'audio/mpeg', ptt: !!media?.ptt });
                await sock.sendMessage(targetOwner, { text: attr });
            }
            log.log(`[AntiVV] Revealed view-once from ${senderNum} in ${jid} to owner ${targetOwner.split('@')[0]}`);
        } catch (err) {
            log.error(`[AntiVV] Send error to ${targetOwner}:`, err.message);
        } finally {
            if (file?.cleanup) file.cleanup();
        }
    } catch (e) {
        log.error('[AntiVV] auto-reveal error:', e.message, e.stack);
    }
}

module.exports = { handleAntiViewOnce, findViewOnce, shouldAutoRevealViewOnce, isViewOnceTarget };
