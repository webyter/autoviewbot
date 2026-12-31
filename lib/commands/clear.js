'use strict';

module.exports = async function clearCommand({ m, jid, reply, clearHistory, historyKey, fb, DIV }) {
    // Per-speaker key must match the one askGroq uses (audit L20)
    const group = jid.endsWith('@g.us');
    if (group) {
        const participants = [...new Set([m.key.participant, m.participant, m.key.participantAlt].filter(Boolean))];
        if (!participants.length) return reply('Could not identify your group history. Please try again.');
        for (const p of participants) clearHistory(historyKey(jid, p));
    } else {
        for (const chat of new Set([jid, m.key.remoteJid, m.key.remoteJidAlt].filter(Boolean))) {
            clearHistory(historyKey(chat, undefined));
        }
    }
    await reply(
`*🧹 ${fb('MEMORY CLEARED')}*
${DIV}
Your ChatAI history in this chat is cleared.
Next reply starts fresh.`);
};
