'use strict';

const { msgSignature } = require('./message-utils');

async function handleAntiDelete({
    sock, m, jid, state, userSettings, ownerJid, jidNormalizedUser,
    statusStore, msgStore, revokedIds, alertedStatus, statusAlertTtl,
    resolveAuthorJid, prepareRecoveredContent, copyNForward, log = console
}) {
    const protoKey = m.message.protocolMessage.key || {};
    const targetId = protoKey.id;
    let isStatus = protoKey.remoteJid === 'status@broadcast' || jid === 'status@broadcast';
    if (!isStatus && targetId && statusStore.has(targetId)) isStatus = true;

    const adEnabled = isStatus ? (userSettings.antideleteStatus !== false) : (userSettings.antideleteMsg !== false);
    if (!adEnabled || !targetId || revokedIds.has(targetId)) return;

    revokedIds.add(targetId);
    if (revokedIds.size > 300) revokedIds.delete(revokedIds.values().next().value);

    let oldMsg = isStatus ? statusStore.get(targetId) : msgStore.get(targetId);
    if (!oldMsg && !isStatus && statusStore.has(targetId)) {
        isStatus = true;
        oldMsg = statusStore.get(targetId);
    }
    if (!oldMsg && isStatus && msgStore.has(targetId)) {
        isStatus = false;
        oldMsg = msgStore.get(targetId);
    }

    if (!(oldMsg && oldMsg.key && oldMsg.message)) {
        log.log(`[Anti-Delete] Revocation received for uncached ${isStatus ? 'status' : 'message'} (id: ${targetId})`);
        revokedIds.delete(targetId);
        return;
    }

    const authorJid = await resolveAuthorJid(sock, oldMsg.key);
    const displayJid = authorJid || oldMsg.key.participant || oldMsg.key.remoteJid || 'sender';
    if (isStatus) {
        const sig = (oldMsg.key.participant || '') + '|' + msgSignature(oldMsg);
        const last = alertedStatus.get(sig);
        if (last && Date.now() - last < statusAlertTtl) {
            log.log(`[Anti-Delete] Suppressed duplicate status alert (${displayJid.split('@')[0]})`);
            return;
        }
        alertedStatus.set(sig, Date.now());
        if (alertedStatus.size > 300) alertedStatus.delete(alertedStatus.keys().next().value);
    }

    const targetOwner = ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
    if (!targetOwner) return;

    log.log(`[Anti-Delete] Detected deleted ${isStatus ? 'status' : 'message'} from ${displayJid} (routing to owner ${targetOwner.split('@')[0]})`);

    let recovered = null;
    try {
        recovered = await prepareRecoveredContent(sock, oldMsg, displayJid, isStatus);
    } catch (e) {
        log.error('[Anti-Delete] Content recovery preparation error:', e?.stack || e);
    }

    try {
        const alert = {
            text: `🛡️ *Anti-Delete Detected*\n\n*From:* @${displayJid.split('@')[0]}${isStatus ? '\n*Type:* Deleted status' : ''}\n*Message:*`,
            mentions: [displayJid]
        };
        await sock.sendMessage(targetOwner, alert, !isStatus && oldMsg ? { quoted: oldMsg } : undefined);
    } catch (e) {
        log.error(`[Anti-Delete] Alert error to ${targetOwner}:`, e?.message || e);
    }

    if (recovered?.msg) {
        try {
            await sock.sendMessage(targetOwner, recovered.msg);
        } catch (e) {
            log.error(`[Anti-Delete] Forward error to ${targetOwner}:`, e?.message || e);
        }
    } else if (recovered?.raw) {
        try {
            await copyNForward(sock, targetOwner, recovered.raw);
        } catch (e) {
            log.error(`[Anti-Delete] Raw forward error to ${targetOwner}:`, e?.message || e);
        }
    }
    if (recovered?.cleanup) recovered.cleanup();
}

module.exports = { handleAntiDelete };
