'use strict';

module.exports = async function statusreactCommand({ parts, prefix, reply, apply, userSettings, parseEmojis, fb, DIV, onOff }) {
    const v = (parts[0] || '').toLowerCase();
    if (v === 'emojis' || v === 'emoji') {
        const emoList = parts.slice(1).join(' ').trim();
        if (!emoList) {
            const cur = Array.isArray(userSettings.reactEmojis) ? userSettings.reactEmojis.join(' ') : (userSettings.reactEmojis || '❤️ 🖤 💚 🤍 💙 🩷 🩵');
            return reply(
`⚙️ *${fb('REACT EMOJIS')}*
${DIV}
Current: ${cur}
Usage: \`${prefix}statusreact emojis ❤️ 🔥 👏 😍\``);
        }
        const emojis = parseEmojis(emoList);
        if (!emojis) return reply('Use 1–10 valid emojis separated by spaces.');
        await apply({ reactEmojis: emojis },
`✅ *${fb('REACT EMOJIS UPDATED')}*
${DIV}
Reactions set to: ${emojis.join(' ')}`);
        return;
    }
    if (parts.length !== 1 || (v !== 'on' && v !== 'off')) return reply(
`⚙️ *${fb('STATUS REACT')}* is ${onOff(userSettings.statusReact)}
${DIV}
Usage: \`${prefix}statusreact on\` or \`${prefix}statusreact off\`
or \`${prefix}statusreact emojis ❤️ 🖤 💚\``);
    await apply({ statusReact: v === 'on' },
`${v === 'on' ? '✅' : '⛔'} *${fb('STATUS REACT')} ${fb(v.toUpperCase())}*
${DIV}
${v === 'off' ? 'Reactions disabled.' : userSettings.autostatus === false
    ? 'Preference saved. Run ' + prefix + 'autostatus on to start reacting.' : 'Reactions enabled.'}`);
};
