'use strict';
const { uptime } = require('../command-style');

module.exports = async function pingCommand({ sock, m, reply, socketLatency, fb, DIV, fmtMs }) {
    const ms = await socketLatency(sock);
    // Baileys messageTimestamp can be a Long — Number() on it yields NaN.
    const tsNum = typeof m.messageTimestamp?.toNumber === 'function'
        ? m.messageTimestamp.toNumber()
        : Number(m.messageTimestamp || 0);
    const delta = Number.isFinite(tsNum) && tsNum > 0 ? Math.max(0, Date.now() - tsNum * 1000) : null;
    await reply(
`*⚡ ${fb('PONG')}*
${DIV}
Socket ${fmtMs(ms)}
Message age ${fmtMs(delta)}
Uptime \`${uptime()}\``);
};
