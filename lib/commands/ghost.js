'use strict';

module.exports = async function ghostCommand({ parts, prefix, reply, apply, userSettings, fb, DIV }) {
    const v = (parts[0] || '').toLowerCase();
    if (parts.length !== 1 || (v !== 'on' && v !== 'off')) return reply(
`👻 *${fb('GHOST MODE')}* is ${userSettings.presence === 'off' ? 'ON ✅' : 'OFF ❌'}
${DIV}
Usage: \`${prefix}ghost on\` (invisible) or \`${prefix}ghost off\` (natural presence)`);
    const newPresence = v === 'on' ? 'off' : 'auto';
    await apply({ presence: newPresence },
`👻 *${fb('GHOST MODE')} ${fb(v.toUpperCase())}*
${DIV}
${v === 'on' ? 'Ghost mode enabled (invisible presence).' : 'Ghost mode disabled (natural presence).'}`);
};
