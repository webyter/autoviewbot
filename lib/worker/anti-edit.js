'use strict';

const { unwrapContent } = require('./message-utils');

const EDIT_MEDIA_KEYS = ['imageMessage', 'videoMessage', 'ptvMessage', 'documentMessage'];
const MAX_EDIT_TEXT_LEN = 1500;

function isMessageEditType(type) {
    return type === 14 || type === 'MESSAGE_EDIT';
}

function extractEditableText(msg) {
    const c = unwrapContent(msg);
    if (!c || typeof c !== 'object') return '';
    const text = c.conversation
        ?? c.extendedTextMessage?.text
        ?? c.imageMessage?.caption
        ?? c.videoMessage?.caption
        ?? c.ptvMessage?.caption
        ?? c.documentMessage?.caption
        ?? c.liveLocationMessage?.caption;
    return typeof text === 'string' ? text : '';
}

function extractEditPayload({ key, update, rawMessage, message } = {}) {
    // Path 1: messages.update (primary Baileys 7.3.1 path)
    if (update?.message) {
        const upMsg = update.message;
        const proto = (upMsg.protocolMessage && isMessageEditType(upMsg.protocolMessage.type) && upMsg.protocolMessage.editedMessage)
            ? upMsg.protocolMessage
            : (upMsg.editedMessage?.message?.protocolMessage && isMessageEditType(upMsg.editedMessage.message.protocolMessage.type) && upMsg.editedMessage.message.protocolMessage.editedMessage)
                ? upMsg.editedMessage.message.protocolMessage
                : null;
        const editedRaw = proto ? proto.editedMessage : upMsg.editedMessage?.message;
        if (editedRaw) {
            const targetId = proto?.key?.id || key?.id;
            const chatJid = proto?.key?.remoteJid || key?.remoteJid;
            if (targetId) {
                return {
                    targetId,
                    chatJid,
                    key: { ...(key || {}), ...(proto?.key || {}), id: targetId, remoteJid: chatJid },
                    editedContent: unwrapContent(editedRaw)
                };
            }
        }
    }

    // Path 2: messages.upsert (fallback raw protocol path)
    const rawProto = rawMessage?.editedMessage?.message?.protocolMessage;
    const msgProto = message?.protocolMessage;
    const proto = (rawProto && isMessageEditType(rawProto.type) && rawProto.editedMessage)
        ? rawProto
        : (msgProto && isMessageEditType(msgProto.type) && msgProto.editedMessage)
            ? msgProto
            : null;
    if (proto) {
        const targetId = proto.key?.id || key?.id;
        const chatJid = proto.key?.remoteJid || key?.remoteJid;
        if (targetId) {
            return {
                targetId,
                chatJid,
                key: { ...(key || {}), ...(proto.key || {}), id: targetId, remoteJid: chatJid },
                editedContent: unwrapContent(proto.editedMessage)
            };
        }
    }

    return null;
}

function mergeEditedMessage(existingMsg, editedContent) {
    const existing = unwrapContent(existingMsg);
    const edited = unwrapContent(editedContent);
    if (!edited || typeof edited !== 'object') return existing;
    if (!existing || typeof existing !== 'object') return edited;
    for (const k of EDIT_MEDIA_KEYS) {
        if (existing[k] && edited[k]) {
            return {
                ...existing,
                [k]: {
                    ...existing[k],
                    ...edited[k],
                    caption: edited[k].caption ?? ''
                }
            };
        }
    }
    return edited;
}

function clipText(value, limit = MAX_EDIT_TEXT_LEN) {
    const str = String(value || '');
    return str.length > limit ? str.slice(0, limit) + '…' : str;
}

async function handleAntiEdit({
    sock, edit, state, userSettings, ownerJid, jidNormalizedUser,
    msgStore, recoveryCache, editedAlerts, resolveAuthorJid, log = console
}) {
    if (!edit?.targetId || !edit.editedContent) return false;
    const initialChatJid = edit.chatJid || edit.key?.remoteJid || '';
    if (initialChatJid === 'status@broadcast' || initialChatJid.endsWith('@newsletter')) return false;

    const oldMsg = msgStore.get(edit.targetId);
    const chatJid = edit.chatJid || oldMsg?.key?.remoteJid || '';
    if (chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return false;

    const beforeText = oldMsg?.message ? extractEditableText(oldMsg.message) : '';
    const afterText = extractEditableText(edit.editedContent);

    if (oldMsg?.message && recoveryCache?.putMessage) {
        recoveryCache.putMessage(edit.targetId, mergeEditedMessage(oldMsg.message, edit.editedContent), oldMsg.key || edit.key);
    }

    if (userSettings?.antiedit === false) return false;
    if (edit.key?.fromMe === true || oldMsg?.key?.fromMe === true) return false;
    if (!oldMsg?.message) {
        log.log(`[Anti-Edit] Edit received for uncached message (id: ${edit.targetId})`);
        return false;
    }
    if ((!beforeText && !afterText) || beforeText === afterText) return false;

    const dedupKey = `${edit.targetId}|${afterText}`;
    if (editedAlerts) {
        if (editedAlerts.has(dedupKey)) return false;
        editedAlerts.add(dedupKey);
        if (editedAlerts.size > 300) editedAlerts.delete(editedAlerts.values().next().value);
    }

    const targetOwner = ownerJid || (state?.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
    if (!targetOwner) return false;

    const authorJid = await resolveAuthorJid(sock, oldMsg.key || edit.key);
    const displayJid = authorJid || oldMsg.key?.participant || oldMsg.key?.remoteJid || edit.key?.participant || chatJid || 'sender';
    const chatLabel = chatJid.endsWith('@g.us') ? `Group (${chatJid.split('@')[0]})` : 'DM';
    const mentions = /@(s\.whatsapp\.net|lid)$/.test(displayJid) ? [displayJid] : undefined;

    log.log(`[Anti-Edit] Detected edit from ${displayJid} in ${chatLabel} (routing to owner ${targetOwner.split('@')[0]})`);

    const text = [
        '✏️ *Anti-Edit Detected*',
        '',
        `*From:* @${displayJid.split('@')[0]}`,
        `*Chat:* ${chatLabel}`,
        `*Before:*\n${clipText(beforeText) || '_(empty)_'}`,
        '',
        `*After:*\n${clipText(afterText) || '_(empty)_'}`
    ].join('\n');

    try {
        await sock.sendMessage(targetOwner, { text, mentions }, oldMsg?.key ? { quoted: oldMsg } : undefined);
        return true;
    } catch (e) {
        log.error(`[Anti-Edit] Alert error to ${targetOwner}:`, e?.message || e);
        return false;
    }
}

module.exports = {
    extractEditableText,
    extractEditPayload,
    mergeEditedMessage,
    handleAntiEdit
};
