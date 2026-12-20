'use strict';

module.exports = async function emojisCommand({ parts, prefix, reply, apply, userSettings, parseEmojis, fb, DIV }) {
    const emoList = parts.join(' ').trim();
    if (!emoList) {
        const cur = Array.isArray(userSettings.reactEmojis) ? userSettings.reactEmojis.join(' ') : (userSettings.reactEmojis || '❤️ 🖤 💚 🤍 💙 🩷 🩵');
        return reply(
`⚙️ *${fb('REACT EMOJIS')}*
${DIV}
Current: ${cur}
Usage: \`${prefix}emojis ❤️ 🔥 👏 😍\``);
    }
    const emojis = parseEmojis(emoList);
    if (!emojis) return reply('Use 1–10 valid emojis separated by spaces.');
    await apply({ reactEmojis: emojis },
`✅ *${fb('REACT EMOJIS UPDATED')}*
${DIV}
Reactions set to: ${emojis.join(' ')}`);
};
