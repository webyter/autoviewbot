'use strict';

module.exports = async function saveCommand({ fail, send, sock, m, jid, prefix, context, jidNormalizedUser, reply, getOwnerJid, mentionJidFor, _statusStore, activeStatus, copyNForward, fb, DIV }) {
    const ownerJid = (typeof getOwnerJid === 'function' && getOwnerJid()) ||
        (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    if (!ownerJid) return reply(
`*📥 ${fb('STATUS SAVER')}*
${DIV}
Bot not connected yet —
wait for it to come online.`);
    const ctx = context;
    const now = Date.now();
    let target = ctx.stanzaId ? _statusStore.get(ctx.stanzaId) : null;
    // A missing or expired quoted status must never select a different post.
    if (!ctx.stanzaId && !ctx.quotedMessage && ctx.remoteJid !== 'status@broadcast') {
        const author = ctx.participant && jidNormalizedUser(ctx.participant);
        for (const post of _statusStore.values()) {
            if (!activeStatus(post, now) || (author && (!post.participant || jidNormalizedUser(post.participant) !== author))) continue;
            if (!target || post.ts > target.ts) target = post;
        }
    }
    if (!activeStatus(target, now)) return reply(
`*📥 ${fb('STATUS SAVER')}*
${DIV}
No saved status found.

_View some statuses, then reply
to one with_ \`${prefix}save\` _— or send_
\`${prefix}save\` _alone for the latest._`);
    try {
        const rawAuthor = target.key?.participantAlt || target.participant || target.key?.participant || '';
        const resolved = rawAuthor && typeof mentionJidFor === 'function'
            ? await mentionJidFor(sock, jid || 'status@broadcast', rawAuthor, m)
            : (rawAuthor ? jidNormalizedUser(rawAuthor) : '');
        const norm = resolved ? jidNormalizedUser(resolved) : '';
        const digits = norm.split('@')[0];
        const label = norm.endsWith('@s.whatsapp.net') && /^\d+$/.test(digits)
            ? `+${digits}`
            : (digits || 'unknown');
        await send(ownerJid, { text:
`*📥 ${fb('SAVING STATUS…')}*
${DIV}
From: \`${label}\`` });
        await copyNForward(sock, ownerJid, { key: target.key, message: target.message });
        await reply(
`*✅ ${fb('STATUS SAVED')}*
${DIV}
Status delivered to your chat.`);
    } catch (e) {
        fail();
        console.error('[Cmd] status save failed:', e.message);
        await reply(`*⚠️ ${fb('SAVE FAILED')}*
Please try again.`).catch(() => {});
    }
};
