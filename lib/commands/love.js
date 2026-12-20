'use strict';

module.exports = async function loveCommand({ sock, m, jid, prefix, context, isOwner, jidNormalizedUser, reply, getOwnerJid, fb, DIV }) {
    // Tag one person (or two — ships the tagged pair). The same pair
    // always scores the same: it's fate, not luck.
    const mentions = context.mentionedJid || [];
    const sender = isOwner ? (getOwnerJid?.() || sock.user?.id) : (m.key.participant || jid);
    const a = mentions[0] && jidNormalizedUser(mentions[0]);
    const b = (mentions[1] || sender) && jidNormalizedUser(mentions[1] || sender);
    const nm = (j) => { const s = String(j || '?'); return s.includes('@') ? s.split('@')[0] : s; };
    if (!a || !b || nm(a) === nm(b)) {
        await reply(
`*💖 ${fb('LOVE METER')}*
${DIV}
Tag someone:

${prefix}love @user`);
        return;
    }
    const pair = [String(a), String(b)].sort().join('|');
    let h = 0;
    for (const c of pair) h = (h * 31 + c.codePointAt(0)) >>> 0;
    const pct = 40 + (h % 61); // 40–100% — love is optimistic
    const hearts = '💖'.repeat(Math.round(pct / 20));
    const verdict = pct >= 80 ? 'Matched in heaven! 💍'
        : pct >= 60 ? 'Strong vibes. Put a ring on it soon.'
        : "It's complicated. Biblically.";
    await reply(
`*💖 ${fb('LOVE METER')}*
${DIV}
${nm(a)} 💖 ${nm(b)}
${hearts} *${pct}%*
_${verdict}_`);
};
