'use strict';

const { groupRoster, participantSucceeded, samePhone } = require('../command-access');

const LINK_PATTERN = /(https?:\/\/|www\.|chat\.whatsapp\.com|t\.me|discord\.gg|youtube\.com|youtu\.be|instagram\.com|facebook\.com|tiktok\.com|bit\.ly|tinyurl|wa\.me|\b\w+\.(com|net|org|io|gh|info)\b)/i;

async function handleAntiLink({
    sock, m, jid, state, userSettings, jidNormalizedUser,
    resolveAuthorJid, antilinkWarns, log = console
}) {
    if (!jid.endsWith('@g.us') || !userSettings.antilink || !userSettings.groupAdmin || m.key.fromMe) return false;
    const txt = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || m.message.videoMessage?.caption || m.message.documentMessage?.caption || '';
    if (!LINK_PATTERN.test(txt)) return false;

    try {
        const metaAL = await sock.groupMetadata(jid).catch(() => null);
        const senderAL = m.key.participant;
        const senderOpJid = await resolveAuthorJid(sock, m.key) || senderAL;
        const { member, admin } = groupRoster(metaAL, jidNormalizedUser);
        const sender = member(senderAL, m.key.participantAlt, senderOpJid);
        const adminListAL = Array.isArray(userSettings.admins) ? userSettings.admins : [];
        const listed = adminListAL.some(n =>
            samePhone(n, senderOpJid) ||
            (sender?.phoneNumber && samePhone(n, sender.phoneNumber))
        );
        const bot = member(sock.user?.id, sock.user?.lid, state.creds?.me?.id, state.creds?.me?.lid);
        if (!listed && sender && !admin(sender) && admin(bot)) {
            await sock.sendMessage(jid, { delete: m.key });
            const warnActor = jidNormalizedUser(sender?.id || senderOpJid || senderAL || '');
            const wKey = `${jid}:${warnActor}`;
            const now = Date.now();
            const prior = antilinkWarns.get(wKey);
            const row = prior?.expires > now ? prior : { count: 0, expires: now + 86400000 };
            const wCount = ++row.count;
            antilinkWarns.set(wKey, row);
            if (antilinkWarns.size > 4096) antilinkWarns.delete(antilinkWarns.keys().next().value);
            const mentionAL = senderOpJid;
            if (wCount === 1) {
                await sock.sendMessage(jid, { text: `@${mentionAL.split('@')[0]} links not allowed`, mentions: [mentionAL] });
                log.log(`[AntiLink] Warned ${mentionAL.split('@')[0]} in ${jid} (1st link)`);
            } else if (wCount >= 3) {
                const result = await sock.groupParticipantsUpdate(jid, [sender.id], 'remove');
                if (!participantSucceeded(result)) return true;
                log.log(`[AntiLink] Removed ${senderOpJid.split('@')[0]} in ${jid} (3rd link)`);
                antilinkWarns.delete(wKey);
            }
            return true;
        }
    } catch (e) {
        log.error('[AntiLink] error', e.message);
    }
    return false;
}

module.exports = { handleAntiLink };
