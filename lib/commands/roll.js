'use strict';

module.exports = async function rollCommand({ parts, reply, fb, DIV }) {
    const { count, sides } = require('../command-input').dice(parts);
    const rolls = Array.from({ length: count }, () => Math.floor(Math.random() * sides) + 1);
    const total = rolls.reduce((a, b) => a + b, 0);
    await reply(
`*🎲 ${fb('ROLL')}*
${DIV}
*${total}*  ·  \`${count}d${sides}\`${rolls.length > 1 ? '\n' + rolls.join(' + ') : ''}`);
};
