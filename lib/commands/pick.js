'use strict';

module.exports = async function pickCommand({ parts, prefix, reply, fb, DIV }) {
    const opts = parts.join(' ').split(',').map(s => s.trim()).filter(Boolean);
    if (opts.length < 2) {
        await reply(
`*🎯 ${fb('PICK')}*
${DIV}
Give me options, comma separated:

${prefix}pick jollof, fried rice, waakye`);
        return;
    }
    const chosen = opts[Math.floor(Math.random() * opts.length)];
    await reply(
`*🎯 ${fb('PICK')}*
${DIV}
From ${opts.length} options, I choose: *${chosen}*`);
};
