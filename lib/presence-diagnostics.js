'use strict';

// Filter trace output before writing it: never persist XML message bodies,
// encryption data, contact addresses, names, or receipt message IDs.
module.exports = function presenceDiagnostics(output) {
    return { write(line) {
        let entry;
        try { entry = JSON.parse(line); } catch { return; }
        if (!entry || typeof entry !== 'object') return;
        // Baileys warnings can include raw nodes, names, message keys and
        // ciphertext. Preserve severity and a safe category, never the payload.
        if (entry.level >= 40) {
            const category = /decrypt|cipher/i.test(entry.msg) ? 'decryption' :
                /receipt|presence/i.test(entry.msg) ? 'notification' :
                /connection|socket/i.test(entry.msg) ? 'connection' : 'transport';
            output.write(JSON.stringify({
                level: Number(entry.level), time: entry.time, pid: entry.pid,
                msg: 'WhatsApp diagnostic', category
            }) + '\n');
            return;
        }
        if (entry.msg !== 'xml send' || typeof entry.xml !== 'string') return;
        const header = entry.xml.trim().match(/^<(presence|receipt)\b([^>]*)>/);
        if (!header) return;
        const type = header[2].match(/\btype=["']([^"']*)["']/)?.[1];
        output.write(JSON.stringify({
            level: 30, time: entry.time, pid: entry.pid,
            msg: 'Notification transport diagnostic',
            stanza: header[1], type: type ? (/^[a-z_-]{1,32}$/.test(type) ? type : 'unknown') : (header[1] === 'presence' ? 'available (implicit)' : 'delivery')
        }) + '\n');
    } };
};
