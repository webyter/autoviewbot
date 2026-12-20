'use strict';

module.exports = async function vvCommand({ fail, send, sock, m, jid, prefix, context, jidNormalizedUser, reply, getOwnerJid, loadBaileys, cachedQuote, mentionJidFor, fb, DIV }) {
    // LID accounts: sock.user.id can be a LID — messaging it goes
    // nowhere. Prefer the real PN from the worker's creds.
    const ownerJid2 = (typeof getOwnerJid === 'function' && getOwnerJid()) ||
        (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    const isGroup = jid.endsWith('@g.us');
    const dest = isGroup ? jid : ownerJid2;
    if (!dest) return reply(
`*🔓 ${fb('VIEW-ONCE')}*
${DIV}
Bot not connected yet.`);
    const qctx = context;
    const qmsg = qctx?.quotedMessage;
    const qid = qctx?.stanzaId;
    if (!qmsg && !qid) {
        const destination = isGroup ? 'The result will be visible to everyone in this group.' : 'The result goes to your self-chat.';
        return reply(`*🔓 ${fb('VIEW-ONCE')}*
${DIV}
No message was quoted. Swipe right on the photo or video, then send \`${prefix}vv\` as a reply.\n${destination}`);
    }
    try {
        // Prefer the original cached message (has correct key + media fields for reupload/download)
        let sourceMsg = cachedQuote(qid);
        if (!sourceMsg && qmsg) {
            const qParticipant = qctx.participant || qctx.participantPn || qctx.remoteJid || undefined;
            const ownIds = [ownerJid2, sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser);
            const qKey = qid ? {
                remoteJid: qctx.remoteJid || jid,
                fromMe: qctx.fromMe === true || !!(qParticipant && ownIds.includes(jidNormalizedUser(qParticipant))),
                id: qid,
                ...(qParticipant && /@(g\.us|broadcast)$/.test(qctx.remoteJid || jid) ? { participant: qParticipant } : {})
            } : m.key;
            sourceMsg = { key: qKey, message: qmsg };
        }
        if (!sourceMsg?.message || Object.keys(sourceMsg.message).length === 0) {
            throw Object.assign(new Error('WhatsApp did not deliver this message to the linked device. Open view-once media in WhatsApp on your phone, or ask the sender to resend it as ordinary media.'), { code: 'MEDIA_UNAVAILABLE' });
        }
        // Recent WhatsApp versions can withhold the view-once payload
        // or its key. Fail explicitly rather than attempting a resend
        // of data the linked device was not given.
        const quoted = require('../media').extractMedia(sourceMsg.message);
        if (quoted.media) {
            const key = require('../media').mediaKeyToBytes(quoted.media.mediaKey);
            if (!(Buffer.isBuffer(key) || key instanceof Uint8Array) || key.length !== 32) {
                throw Object.assign(new Error('WhatsApp did not provide the media key. Open view-once media on your phone, or ask the sender to resend it as ordinary media.'), { code: 'MEDIA_KEY_UNAVAILABLE' });
            }
        }

        // Extract the media object from the message (unwraps
        // ephemeral/view-once/edited envelopes). Handles media that
        // only carries `directPath` (no `url`).
        const { downloadMediaToFile, extractMedia } = require('../media');
        const extracted = extractMedia(sourceMsg.message);
        const inner = extracted.inner;
        const type = extracted.protoKey;

        const senderJid = await mentionJidFor(sock, jid, qctx?.participant || qctx?.participantPn || sourceMsg.key?.participant || '', m);
        const senderNum = senderJid ? senderJid.split('@')[0] : '';
        // Only @-tag when the mention will actually render as the
        // person's name (resolvable phone jid). Otherwise fall back to
        // their WhatsApp profile name (pushname) as plain text — a
        // digit tag nobody can read is worse than a name.
        let resolvable = false;
        if (senderJid) {
            try { const { isLidUser } = await loadBaileys(); resolvable = !isLidUser(senderJid); }
            catch { resolvable = true; }
        }
        const attrText = resolvable ? `from @${senderNum}`
            : `from ${(m.pushName || senderNum || 'unknown').replace(/@/g, '')}`;
        const attrMentions = resolvable ? [senderJid] : [];
        let payload;
        let kind = null;
        let file; // hoisted so the finally below can always clean up the temp media file
        if (type) {
            const media = extracted.media;
            if (!media) throw new Error('View-once media not found in the message.');
            kind = type === 'imageMessage' ? 'image'
                : type === 'videoMessage' ? 'video'
                : type === 'audioMessage' ? 'audio'
                : type === 'stickerMessage' ? 'sticker' : 'document';
            const Baileys = await loadBaileys();
            // Resilient download:
            //  - supports media that only has `directPath` (no `url`),
            //    which is how current WhatsApp builds deliver view-once
            //    media (Baileys' downloadMediaMessage rejects those);
            //  - on a 404/410 from the CDN it asks the SENDER's device
            //    to re-upload the media (Baileys' own reupload path is
            //    broken in rc14: it checks error.status, but Boom keeps
            //    the status in error.output.statusCode);
            //  - streams to a temp file and uploads from disk, so a big
            //    video never has to fit in RAM (Render free has 512 MB).
            try {
                file = await downloadMediaToFile(sock, Baileys, {
                    key: sourceMsg.key,
                    media,
                    protoKey: type,
                    timeoutMs: 20000
                });
            } catch (e) {
                const status = e?.status || e?.output?.statusCode;
                console.error('[Cmd] reveal download error:', {
                    id: sourceMsg.key?.id, fromMe: sourceMsg.key?.fromMe,
                    status, reason: e?.message || String(e),
                    hasMediaKey: !!media.mediaKey,
                    mediaKeyLength: media.mediaKey?.length,
                    hasUrl: !!media.url, hasDirectPath: !!media.directPath
                });
                // Only map to the friendly "not available" message when
                // the media really is unavailable — other errors (a
                // missing media key, a decrypt failure) must keep their
                // own reason so the cause is visible.
                if (status === 404 || status === 410) {
                    throw new Error('Media is no longer available to this linked device. Ask the sender to resend it as ordinary media if you need a copy.');
                }
                throw e;
            }
            // (Samuel) reveals carry a light "from @user" attribution —
            // caption where the media supports one, companion line
            // otherwise (stickers and voice notes can't hold captions).
            if (kind === 'image') payload = { image: { url: file.path }, caption: attrText, mentions: attrMentions };
            else if (kind === 'video') payload = { video: { url: file.path }, caption: attrText, mentions: attrMentions };
            else if (kind === 'audio') payload = { audio: { url: file.path }, mimetype: media.mimetype || 'audio/mpeg', ptt: !!media.ptt };
            else if (kind === 'sticker') payload = { sticker: { url: file.path } };
            else payload = { document: { url: file.path }, mimetype: media.mimetype || 'application/octet-stream', fileName: media.fileName || `reveal-${Date.now()}`, caption: attrText, mentions: attrMentions };
        } else {
            const text = inner.conversation || inner.extendedTextMessage?.text || inner.caption || "";
            if (!text || !String(text).trim()) throw new Error('No media content was supplied to this linked device. Open view-once media in WhatsApp on your phone.');
            payload = { text: `${attrText}\n\n${String(text)}`, mentions: attrMentions };
        }
        try {
            await send(dest, payload);
            if (kind === 'audio' || kind === 'sticker') {
                await send(dest, { text: attrText, mentions: attrMentions });
            }
        } finally {
            // The temp file holds the media — remove it as soon as the
            // upload finished (or failed).
            if (typeof file !== 'undefined' && file?.cleanup) file.cleanup();
        }
    } catch (e) {
        fail();
        console.error('[Cmd] reveal failed:', e?.message || e);
        // Report to the owner privately, including group-command failures.
        // Never disclose quoted content or private message identifiers.
        try { await send(ownerJid2, { text: `vv failed: ${e.message || 'Media unavailable'}` }); }
        catch (e2) { console.error('[Cmd] reveal feedback failed:', e2.message); }
    }
};
