'use strict';

module.exports = async function prefixCommand({ parts, prefix, isOwner, reply, apply, userSettings, validPrefix, fb, DIV }) {
    if (!isOwner) return;
    const newPfx = parts.join(' ');
    if (newPfx && !validPrefix(newPfx)) return reply('Use 1–3 punctuation characters as the command prefix.');
    if (!newPfx) return reply(
`⚙️ *${fb('COMMAND PREFIX')}* is \`${userSettings.commandPrefix || '.'}\`
${DIV}
Usage: \`${prefix}prefix <prefix>\` (e.g. \`${prefix}prefix !\` or \`${prefix}prefix .\`)`);
    await apply({ commandPrefix: newPfx },
`✅ *${fb('COMMAND PREFIX')} UPDATED*
${DIV}
Prefix set to \`${newPfx}\`. You can now run commands starting with \`${newPfx}\`.`);
};
