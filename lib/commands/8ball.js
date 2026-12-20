'use strict';

module.exports = async function eightBallCommand({ parts, prefix, reply, fb, DIV, EIGHT_BALL }) {
    const q = parts.join(' ');
    if (!q) {
        await reply(
`*🔮 ${fb('MAGIC 8-BALL')}*
${DIV}
Ask me something:

${prefix}8ball will I pass my exam?`);
        return;
    }
    const a = EIGHT_BALL[Math.floor(Math.random() * EIGHT_BALL.length)];
    await reply(
`*🔮 ${fb('MAGIC 8-BALL')}*
${DIV}
❓ _${q}_
🔮 ${a}`);
};
