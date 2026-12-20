'use strict';

module.exports = async function clearCommand({ m, jid, reply, clearHistory, historyKey, fb, DIV }) {
    // Per-speaker key must match the one askGroq uses (audit L20)
    const group = jid.endsWith('@g.us');
    const participant = group ? (m.key.participant || m.participant || m.key.participantAlt) : undefined;
    if (group && !participant) return reply('Could not identify your group history. Please try again.');
    clearHistory(historyKey(jid, participant));
    await reply(
`*🧹 ${fb('MEMORY CLEARED')}*
${DIV}
Your ChatAI history in this chat is cleared.
Next reply starts fresh.`);
};
