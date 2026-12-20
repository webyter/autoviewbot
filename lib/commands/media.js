'use strict';

module.exports = async function mediaCommand({ fail, send, sock, jid, prefix, context, jidNormalizedUser, reply, getOwnerJid, loadBaileys, cachedQuote, fb, DIV }) {
    // Save ANY media (not just status / view-once) to the owner.
    const ownerJidM = (typeof getOwnerJid === 'function' && getOwnerJid()) ||
        (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    if (!ownerJidM) return reply(`*📥 ${fb('MEDIA SAVER')}*\n${DIV}\nBot not connected yet.`);
    const mctx = context;
    const mid = mctx?.stanzaId;
    const mq = mctx?.quotedMessage;
    let src = cachedQuote(mid);
    if (!src && mq) {
        const participant = mctx.participant || mctx.participantPn;
        const ownIds = [ownerJidM, sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser);
        src = {
            key: {
                remoteJid: mctx.remoteJid || jid,
                id: mid,
                fromMe: mctx.fromMe === true || !!(participant && ownIds.includes(jidNormalizedUser(participant))),
                ...(participant ? { participant } : {})
            },
            message: mq
        };
    }
    if (!src?.message) return reply(
`*📥 ${fb('MEDIA SAVER')}*
${DIV}
Reply to a photo, video, voice note or
document with \`${prefix}media\` and I'll send it
to your chat.`);
    let file;
    try {
        const { downloadMediaToFile, extractMedia } = require('../media');
        const Baileys = await loadBaileys();
        const ex = extractMedia(src.message);
        if (!ex.protoKey) throw new Error('That message has no media (image/video/audio/document).');
        // Stream to disk and upload from there — a large video must not
        // have to fit in RAM (Render free instances have 512 MB).
        file = await downloadMediaToFile(sock, Baileys, {
            key: src.key,
            media: ex.media,
            protoKey: ex.protoKey,
            timeoutMs: 20000
        });
        const who = (src.key?.participant || src.key?.remoteJid || jid).split('@')[0];
        const media = ex.media;
        const cap = media.caption ? `\n\n${media.caption}` : '';
        if (ex.protoKey === 'imageMessage') await send(ownerJidM, { image: { url: file.path }, caption: `📥 from @${who}${cap}` });
        else if (ex.protoKey === 'videoMessage') await send(ownerJidM, { video: { url: file.path }, caption: `📥 from @${who}${cap}` });
        else if (ex.protoKey === 'audioMessage') await send(ownerJidM, { audio: { url: file.path }, mimetype: media.mimetype || 'audio/mpeg', ptt: !!media.ptt });
        else await send(ownerJidM, { document: { url: file.path }, mimetype: media.mimetype || 'application/octet-stream', fileName: media.fileName || `media-${Date.now()}`, caption: `📥 from @${who}` });
        await reply(`*✅ ${fb('MEDIA SAVED')}*\n${DIV}\nSent to your chat.`);
    } catch (e) {
        fail();
        console.error('[Cmd] media save failed:', e?.message || e);
        await reply(`*⚠️ ${fb('SAVE FAILED')}*\nPlease try again.`).catch(() => {});
    } finally {
        if (file?.cleanup) file.cleanup();
    }
};
