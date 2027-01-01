'use strict';

module.exports = async function settingsCommand({ reply, userSettings, fb, DIV }) {
    const onOff = enabled => enabled ? '🟢 On' : '⚪ Off';
    const allow = userSettings.allow || [], block = userSettings.block || [];
    const groqModel = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
    const groqKeySet = require('../groqAI').getGroqStatus().configured;
    await reply(
`*⚙️ ${fb('SETTINGS')}*
${DIV}
💬 *${fb('ChatAI')}*
Replies · ${onOff(userSettings.chatai)}
Voice notes · ${onOff(userSettings.voiceNotes === true)}
Voice replies · ${onOff(userSettings.voiceReplies === true)}
Photos · ${onOff(userSettings.imageAI === true)}
Group AI · ${onOff(userSettings.groupChatAI)}
Persona · ${userSettings.persona ? `"${userSettings.persona.slice(0, 40)}${userSettings.persona.length > 40 ? '…' : ''}"` : '—'}
Allow · ${allow.length ? String(allow.length) : 'everyone'}
Block · ${block.length}
Model · \`${groqModel}\`
API key · ${groqKeySet ? 'Configured' : 'Missing'}

👁️ *${fb('Automation')}*
Presence · \`${userSettings.presence || 'auto'}\`
View status · ${onOff(userSettings.autostatus)}
React status · ${onOff(userSettings.statusReact)}
React emojis · ${Array.isArray(userSettings.reactEmojis) ? userSettings.reactEmojis.join(' ') : (userSettings.reactEmojis || '❤️ 🖤 💚 🤍 💙 🩷 🩵')}
Restore messages · ${onOff(userSettings.antidelete)}
Restore statuses · ${onOff(userSettings.antideleteStatus)}
Anti-Edit · ${onOff(userSettings.antiedit !== false)}
Anti-tag Status · ${onOff(userSettings.antiTagStatus)}
Auto View-Once · ${onOff(userSettings.antivv)} (DM ${onOff(userSettings.antivv && userSettings.antivvDm !== false)} · Groups ${onOff(userSettings.antivv && userSettings.antivvGroups !== false)})
Anti-call · ${onOff(userSettings.anticall)}
Anti-link · ${onOff(userSettings.antilink)}
Group Admin · ${onOff(userSettings.groupAdmin)}

👑 *${fb('Access')}*
Mode · ${userSettings.mode || 'self'}
Prefix · \`${userSettings.commandPrefix || '.'}\`
Admins · ${(userSettings.admins || []).length} listed`);
};
