'use strict';

module.exports = async function quoteCommand({ reply, fb, DIV, QUOTES }) {
    const q = QUOTES[Math.floor(Math.random() * QUOTES.length)];
    await reply(
`*💭 ${fb('QUOTE')}*
${DIV}
_${q}_`);
};
