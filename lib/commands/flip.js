'use strict';

module.exports = async function flipCommand({ reply, fb, DIV }) {
    const heads = Math.random() < 0.5;
    await reply(
`*🪙 ${fb('COIN FLIP')}*
${DIV}
✦  *${heads ? 'Heads' : 'Tails'}*`);
};
