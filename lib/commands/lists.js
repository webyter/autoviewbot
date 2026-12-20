'use strict';

module.exports = async function listsCommand({ cmd, parts, prefix, reply, apply, userSettings, phoneNumber, numMatch, fb, DIV }) {
    const action = (parts[0] || 'list').toLowerCase();
    const num = phoneNumber(parts.slice(1).join(' '));
    const list = Array.isArray(userSettings[cmd]) ? [...userSettings[cmd]] : [];
    const head = cmd === 'allow' ? '💬 ' + fb('ALLOW LIST') : '🚫 ' + fb('BLOCK LIST');
    if (action === 'add') {
        if (num.length < 7) return reply(
`*➕ ${head}*
${DIV}
Send a full number (min 7 digits).
_Example: \`${prefix}${cmd} add 233201234567\`_`);
        if (list.some(n => numMatch(n, num))) return reply('That number is already on the list.');
        if (list.length >= 200) return reply('This list already contains 200 numbers.');
        list.push(num);
        await apply({ [cmd]: list },
`*➕ ${head}*
${DIV}
\`+${num}\` added.
Total: *${list.length}* contact${list.length === 1 ? '' : 's'}`);
    } else if (action === 'del' || action === 'remove') {
        if (num.length < 7) return reply(
`*➖ ${head}*
${DIV}
Send a full number (min 7 digits).
_Example: \`${prefix}${cmd} del 233201234567\`_`);
        const next = list.filter(n => !numMatch(n, num));
        if (next.length === list.length) return reply(
`*➖ ${head}*
${DIV}
\`+${num}\` isn't on the list.`);
        await apply({ [cmd]: next },
`*➖ ${head}*
${DIV}
\`+${num}\` removed.
Total: *${next.length}* contact${next.length === 1 ? '' : 's'}`);
    } else {
        await reply(
`*📋 ${head}* (${list.length})
${DIV}
${list.length ? list.map(n => `\`+${n}\``).join('\n') : '_' + (cmd === 'allow' ? 'empty — everyone gets replies' : 'empty — nobody is blocked') + '_'}`);
    }
};
