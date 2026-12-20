'use strict';
const { uptime } = require('../command-style');

module.exports = async function aliveCommand({ sock, reply, userSettings, _statusStore, socketLatency, fb, DIV, fmtMs }) {
    const ms = await socketLatency(sock);
    const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const now = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Accra', hour12: false });
    await reply(
`*💚 ${fb('ONLINE')}*
${DIV}
Socket ${fmtMs(ms)}
Uptime \`${uptime()}\`
Memory \`${rss} MiB\`

${userSettings.chatai ? '🟢' : '⚪'} ChatAI · ${userSettings.chatai ? 'On' : 'Off'}
👁️ Cached statuses · ${_statusStore.size}
_${now} GMT_`);
};
