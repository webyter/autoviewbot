'use strict';

module.exports = async function personaCommand({ parts, prefix, reply, apply, userSettings, fb, DIV }) {
    // (audit L20) parts already has the command shifted off — join the
    // args directly. The old body.slice().slice() arithmetic produced
    // garbage for unexpected spacing.
    const text = parts.join(' ').trim();
    if (!text) return reply(
`*🎭 ${fb('PERSONA')}*
${DIV}
Current: ${userSettings.persona ? `"${userSettings.persona}"` : '_none_'}

Set:  \`${prefix}persona <text>\`
Reset:  \`${prefix}persona clear\`
_Max 1000 characters._`);
    if (text.toLowerCase() === 'clear') return await apply({ persona: '' },
`*🎭 ${fb('PERSONA')}*
${DIV}
Reset to default ✅`);
    if (text.length > 1000) return reply(
`*🎭 ${fb('PERSONA')}*
${DIV}
Too long — 1000 characters max.
_Yours: ${text.length}._`);
    await apply({ persona: text },
`*🎭 ${fb('PERSONA SET')}* ✅
${DIV}
❝ ${text} ❞`);
};
