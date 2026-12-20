'use strict';

module.exports = async function jokeCommand({ reply, fb, DIV, JOKES }) {
    const j = JOKES[Math.floor(Math.random() * JOKES.length)];
    await reply(
`*😂 ${fb('JOKE')}*
${DIV}
${j}`);
};
