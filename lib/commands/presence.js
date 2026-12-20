'use strict';

module.exports = async function presenceCommand({ parts, prefix, reply, apply, userSettings, fb, DIV }) {
    const v = (parts[0] || '').toLowerCase();
    const valid = ['auto', 'online', 'typing', 'recording', 'off'];
    if (parts.length !== 1 || !valid.includes(v)) return reply(
`⚙️ *${fb('PRESENCE')}* is \`${userSettings.presence || 'auto'}\`
${DIV}
Usage: \`${prefix}presence <auto|online|typing|recording|off>\`
• \`auto\` — natural presence
• \`online\` — always online
• \`typing\` — always typing
• \`recording\` — always recording
• \`off\` — ghost mode (invisible)`);
    await apply({ presence: v },
`✅ *${fb('PRESENCE UPDATED')}*
${DIV}
Presence set to \`${v}\`.`);
};
