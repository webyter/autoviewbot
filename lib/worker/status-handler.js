'use strict';

const { unwrapContent, msgSignature } = require('./message-utils');
const isStatusPost = require('../status-post');
const sendStatusReaction = require('../status-reaction');
const { DEFAULT_REACTIONS } = require('../worker-settings');

async function markStatusAsViewed(sock, m, { jidNormalizedUser, resolveAuthorJid, log = console }) {
    if (!sock || !m?.key?.id || m.key.remoteJid !== 'status@broadcast') return false;
    const statusId = m.key.id;
    let sent = false;

    const selfJid = sock.authState?.creds?.me?.id ? jidNormalizedUser(sock.authState.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    const selfLid = sock.authState?.creds?.me?.lid ? jidNormalizedUser(sock.authState.creds.me.lid) : (sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null);

    const rawParticipant = m.key.participant || m.participant || (m.key.fromMe ? (selfLid || selfJid) : null);
    if (!m.key.participant && rawParticipant) m.key.participant = rawParticipant;
    const authorJid = await resolveAuthorJid(sock, m.key).catch(() => null) || (m.key.fromMe ? selfJid : null);

    const candidates = Array.from(new Set([
        rawParticipant,
        authorJid,
        m.key.remoteJidAlt,
        m.key.participantAlt,
        m.key.fromMe ? selfJid : null,
        m.key.fromMe ? selfLid : null
    ].filter(j => j && j !== 'status@broadcast' && !String(j).endsWith('@g.us'))
        .map(j => jidNormalizedUser(j))
        .filter(Boolean)));

    if (!candidates.length) return false;

    const unwrapped = unwrapContent(m.message) || {};
    const isMedia = Boolean(unwrapped.videoMessage || unwrapped.audioMessage || unwrapped.ptvMessage);

    for (const p of candidates) {
        try {
            if (typeof sock.sendReceipt === 'function') {
                await sock.sendReceipt('status@broadcast', p, [statusId], 'read');
                sent = true;
            }
        } catch (e) {
            log.error(`[Status] sendReceipt (read) to ${p.split('@')[0]} failed:`, e.message);
        }

        // Only send read-self on own statuses; on contact statuses it hides our public view.
        if (m.key.fromMe) {
            try {
                if (typeof sock.sendReceipt === 'function') {
                    await sock.sendReceipt('status@broadcast', p, [statusId], 'read-self');
                }
            } catch (e) {
                log.error(`[Status] sendReceipt (read-self) to ${p.split('@')[0]} failed:`, e.message);
            }
        }

        if (isMedia) {
            try {
                if (typeof sock.sendReceipt === 'function') {
                    await sock.sendReceipt('status@broadcast', p, [statusId], 'played');
                }
            } catch {}
        }
    }

    const baseKey = {
        remoteJid: 'status@broadcast',
        id: statusId,
        fromMe: false,
        participant: m.key.participant || candidates[0]
    };

    try {
        await sock.readMessages([baseKey]);
        sent = true;
    } catch (e) {
        log.error('[Status] readMessages (baseKey) failed:', e.message);
    }

    if (authorJid && authorJid !== baseKey.participant) {
        try {
            await sock.readMessages([{ ...baseKey, participant: authorJid }]);
            sent = true;
        } catch (e) {
            log.error('[Status] readMessages (author key) failed:', e.message);
        }
    }

    return sent;
}

async function handleStatusAutomation({
    sock, m, Baileys, state, userSettings, ownerJid, jidNormalizedUser,
    resolveAuthorJid, markViewed, reactedStatus, statusReactTtl,
    reactThrottle, isSocketActive, log = console
}) {
    if (isStatusPost(m.message) && userSettings.autostatus !== false) {
        await markViewed(sock, m);
    }

    if (isStatusPost(m.message) && !m.key.fromMe && userSettings.autostatus !== false && userSettings.statusReact !== false) {
        const statusId = m.key.id;
        const selfJid = sock.authState?.creds?.me?.id ? jidNormalizedUser(sock.authState.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
        const selfLid = sock.authState?.creds?.me?.lid ? jidNormalizedUser(sock.authState.creds.me.lid) : (sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null);
        const participant = m.key.participant || m.participant || (m.key.fromMe ? (selfLid || selfJid) : null);
        if (!m.key.participant && participant) m.key.participant = participant;
        const reactSig = (participant || '') + '|' + msgSignature(m);
        const prevReactAt = reactedStatus.get(reactSig);
        if (prevReactAt && Date.now() - prevReactAt < statusReactTtl) return;

        let emojis = [];
        if (Array.isArray(userSettings.reactEmojis)) {
            emojis = userSettings.reactEmojis.filter(Boolean);
        } else if (typeof userSettings.reactEmojis === 'string') {
            emojis = userSettings.reactEmojis.split(/[\s,]+/).filter(Boolean);
        }
        if (!emojis.length) emojis = DEFAULT_REACTIONS;
        const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];

        reactedStatus.set(reactSig, Date.now());
        if (reactedStatus.size > 300) reactedStatus.delete(reactedStatus.keys().next().value);
        try {
            const nowReact = Date.now();
            const waitMs = Math.max(0, 800 - (nowReact - reactThrottle.lastAt));
            reactThrottle.lastAt = nowReact + waitMs;
            if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));

            if (!isSocketActive() || userSettings.statusReact === false) {
                reactedStatus.delete(reactSig);
                return;
            }
            if (participant) {
                const reactionId = await sendStatusReaction(sock, Baileys, { ...m.key, participant }, randomEmoji);
                log.log(`[Status] Reaction accepted by WhatsApp: ${randomEmoji}, status=${statusId}, reaction=${reactionId}`);
            } else {
                reactedStatus.delete(reactSig);
            }
        } catch (e) {
            reactedStatus.delete(reactSig);
            log.error('[Status] React Error:', e?.message || e);
        }
    }

    if (userSettings.antiTagStatus === true) {
        const ctxInfo = m.message.extendedTextMessage?.contextInfo || m.message.imageMessage?.contextInfo || m.message.videoMessage?.contextInfo || {};
        const mentionedJid = ctxInfo.mentionedJid || [];
        const groupMentions = ctxInfo.groupMentions || [];
        const text = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || m.message.videoMessage?.caption || '';
        const hasGroupTag = mentionedJid.some(j => String(j).endsWith('@g.us')) ||
            groupMentions.some(g => String(g.groupJid || g.jid || '').endsWith('@g.us')) ||
            /@\s*(all|everyone|group)/i.test(text);
        if (hasGroupTag) {
            const senderJid = (await resolveAuthorJid(sock, m.key)) || m.key.participant || m.key.remoteJid;
            log.log(`[Anti-Tag] Status with group tag detected from ${senderJid?.split('@')[0] || 'unknown'} (statuses cannot be revoked by the bot)`);
            try {
                const senderNum = (senderJid || 'unknown').split('@')[0];
                const alertText = `⚠️ *Anti-Tag Status Alert*\n\nGroup tag detected in status broadcast from @${senderNum}.${text ? `\n\nContent: "${text.slice(0, 120)}"` : ''}`;
                const targetOwner = ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
                if (targetOwner) {
                    await sock.sendMessage(targetOwner, { text: alertText, mentions: senderJid ? [senderJid] : [] }).catch(() => {});
                }
            } catch (e) {
                log.error('[Anti-Tag] Alert error:', e.message);
            }
        }
    }
}

async function handleStatusHistorySync({ histMsgs, sock, userSettings, recoveryCache, markViewed, isSocketActive }) {
    if (!Array.isArray(histMsgs) || userSettings.autostatus === false) return;
    const nowMs = Date.now();
    for (const m of histMsgs) {
        if (!isSocketActive() || userSettings.autostatus === false) break;
        if (m.key?.remoteJid !== 'status@broadcast') continue;
        const unwrapped = unwrapContent(m.message);
        if (!isStatusPost(unwrapped)) continue;
        const rawTs = typeof m.messageTimestamp?.toNumber === 'function' ? m.messageTimestamp.toNumber() : Number(m.messageTimestamp || 0);
        const tsMs = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : 0;
        if (tsMs > 0 && nowMs - tsMs > 24 * 60 * 60 * 1000) continue;
        try {
            recoveryCache.putStatus(m.key.id, unwrapped, m.key, m.messageTimestamp);
            await markViewed(sock, { ...m, message: unwrapped });
        } catch {}
    }
}

module.exports = {
    markStatusAsViewed,
    handleStatusAutomation,
    handleStatusHistorySync
};
