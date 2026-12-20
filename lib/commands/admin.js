'use strict';

module.exports = async function adminCommand({ parts, prefix, reply, apply, userSettings, phoneNumber, numMatch, fb, DIV }) {
    const action = parts[0]?.toLowerCase() === 'remove' ? 'del' : (parts[0] || '').toLowerCase();
    const list = Array.isArray(userSettings.admins) ? userSettings.admins : [];
    if (action === 'list') {
        await reply(
`*👑 ${fb('ADMIN LIST')}* (${list.length})
${DIV}
${list.length ? list.map(n => `\`+${n}\``).join('\n') : '_No listed admins._'}
${DIV}
_Add:_ \`${prefix}admin add <number>\`
_Remove:_ \`${prefix}admin del <number>\``);
        return;
    }
    const num = phoneNumber(parts.slice(1).join(' '));
    if ((action !== 'add' && action !== 'del') || !num) {
        // Owner-only command — show the list + usage instead of silence.
        await reply(
`*👑 ${fb('ADMIN LIST')}* (${list.length})
${DIV}
${list.length ? list.map(n => `\`+${n}\``).join('\n') : '_No listed admins._'}
${DIV}
_Add:_ \`${prefix}admin add 233201234567\`
_Remove:_ \`${prefix}admin del 233201234567\``);
        return;
    }
    if (action === 'add' && list.length >= 200) return reply('The administrator list already contains 200 numbers.');
    const next = action === 'add'
        ? (list.some(n => numMatch(n, num)) ? list : [...list, num])
        : list.filter(n => !numMatch(n, num));
    if (next.length !== list.length) {
        await apply({ admins: next },
`*👑 ${fb(action === 'add' ? 'ADMIN ADDED' : 'ADMIN REMOVED')}*
${DIV}
\`+${num}\` — ${action === 'add' ? (userSettings.mode === 'self' ? 'listed. Use ' + prefix + 'mode private to enable admin access' : 'can now use admin commands') : 'removed from the admin list'}.

_${next.length} admin(s) total._`);
    } else {
        await reply(action === 'add' ? 'That number is already an administrator.' : 'That number is not on the administrator list.');
    }
};
