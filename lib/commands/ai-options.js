'use strict';

module.exports = async function ai_optionsCommand({ cmd, parts, prefix, reply, apply, userSettings, fb, DIV, onOff }) {
    const v = (parts[0] || '').toLowerCase();
    const keyMap = {
        groupai: 'groupChatAI',
        groupchatai: 'groupChatAI',
        voicenotes: 'voiceNotes',
        vn: 'voiceNotes',
        voicereplies: 'voiceReplies',
        imageai: 'imageAI'
    };
    const settingKey = keyMap[cmd] || cmd;
    const label = { voiceNotes:'VOICE NOTES', voiceReplies:'VOICE REPLIES', imageAI:'IMAGE AI', groupChatAI:'GROUP AI' }[settingKey];
    const needed = [];
    if (!userSettings.autoreply) needed.push(prefix + 'chatai on');
    if (settingKey === 'voiceReplies' && !userSettings.voiceNotes) needed.push(prefix + 'voicenotes on');
    if (parts.length !== 1 || (v !== 'on' && v !== 'off')) return reply(
`⚙️ *${fb(label)}* is ${onOff(userSettings[settingKey])}
${DIV}
Usage: \`${prefix}${cmd} on\` or \`${prefix}${cmd} off\``);
    await apply({ [settingKey]: v === 'on' },
`${v === 'on' ? '✅' : '⛔'} *${fb(label)} ${fb(v.toUpperCase())}*
${DIV}
${v === 'off' ? 'Feature disabled.' : !needed.length
    ? 'Feature enabled.' : 'Preference saved. Run ' + needed.join(' and ') + ' to enable replies.'}`);
};
