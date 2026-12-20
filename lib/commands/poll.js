'use strict';

module.exports = async function pollCommand({ fail, sock, m, jid, bodyClean, reply, fb }) {
    const poll = require('../command-input').poll(bodyClean);
    try {
        await sock.sendMessage(jid, { poll }, { quoted: m });
    } catch (e) {
        fail();
        console.error('[Cmd] poll failed:', e?.message || e);
        await reply(`*⚠️ ${fb('POLL FAILED')}*\nPlease try again.`).catch(() => {});
    }
};
