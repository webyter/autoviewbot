'use strict';

module.exports = async function toggleCommand({ sock, cmd, parts, prefix, reply, apply, userSettings, viewActiveStatuses, fb, DIV, onOff }) {
    const v = (parts[0] || '').toLowerCase();
    const keyMap = {
        autostatus: 'autostatus',
        antidelete: 'antidelete',
        antideletestatus: 'antideleteStatus',
        antitag: 'antiTagStatus',
        antitagstatus: 'antiTagStatus',
        antivv: 'antivv',
        avv: 'antivv',
        anticall: 'anticall',
        antilink: 'antilink',
        groupadmin: 'groupAdmin',
        chatai: 'chatai',
        autoreply: 'autoreply'
    };
    const settingKey = keyMap[cmd] || cmd;
    const label = cmd === 'avv' ? 'ANTIVV' : cmd.toUpperCase();
    // No/bad argument: show state + usage instead of silence.
    if (parts.length !== 1 || (v !== 'on' && v !== 'off')) return reply(
`⚙️ *${fb(label)}* is ${onOff(userSettings[settingKey])}
${DIV}
Usage: \`${prefix}${cmd} on\` or \`${prefix}${cmd} off\``);
    if (settingKey === 'antilink' && v === 'on' && !userSettings.groupAdmin) {
        return reply('Enable group admin tools before turning on anti-link.');
    }
    if (['chatai', 'autoreply'].includes(settingKey) && v === 'on' && !require('../groqAI').getGroqStatus().configured) {
        return reply('ChatAI requires a server Groq API key.');
    }
    const changes = { [settingKey]: v === 'on' };
    if (settingKey === 'groupAdmin' && v === 'off') changes.antilink = false;
    const saved = await apply(changes,
`${v === 'on' ? '✅' : '⛔'} *${fb(label)} ${fb(v.toUpperCase())}*
${DIV}
Done. ${v === 'on' ? 'Feature enabled.' : 'Feature disabled.'}`);
    if (saved && cmd === 'autostatus' && v === 'on') await viewActiveStatuses(sock);
};
