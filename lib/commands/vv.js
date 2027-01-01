'use strict';

module.exports = async function vvCommand({ cmd, fail, send, sock, m, jid, prefix, context, jidNormalizedUser, reply, getOwnerJid, loadBaileys, cachedQuote, mentionJidFor, fb, DIV }) {
    // LID accounts: sock.user.id can be a LID — messaging it goes
    // nowhere. Prefer the real PN from the worker's creds.
    const ownerJid2 = (typeof getOwnerJid === 'function' && getOwnerJid()) ||
        (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    const isGroup = jid.endsWith('@g.us');
    const forcePrivate = cmd === 'vv2' || cmd === 'pvv' || cmd === 'rvo';
    const dest = (isGroup && !forcePrivate) ? jid : ownerJid2;
    if (!dest) return reply(
`*🔓 ${fb('VIEW-ONCE')}*
${DIV}
Bot not connected yet.`);
    const qctx = context;
    const qmsg = qctx?.quotedMessage;
    const qid = qctx?.stanzaId;
    if (!qmsg && !qid) {
        const destination = (forcePrivate || !isGroup)
            ? 'The result goes privately to your self-chat.'
            : 'The result will be visible to everyone in this group.';
        return reply(`*🔓 ${fb('VIEW-ONCE')}*
${DIV}
No message was quoted. Swipe right on the photo or video, then send \`${prefix}${cmd || 'vv'}\` as a reply.\n${destination}`);
    }
    try {
        const { downloadMediaToFile, extractMedia, mediaKeyToBytes } = require('../media');
        const resolveQuotedMedia = require('../quoted-media');
        const hasValidMediaKey = (msgObj) => {
            const ex = extractMedia(msgObj);
            if (!ex.media) return false;
            const k = mediaKeyToBytes(ex.media.mediaKey);
            return (Buffer.isBuffer(k) || k instanceof Uint8Array) && k.length === 32;
        };

        // Prefer the original cached message (has correct key + media fields for reupload/download).
        // If the cached copy lacks a 32-byte mediaKey while the quote carries one, merge the quote message.
        let sourceMsg = cachedQuote(qid);
        if (sourceMsg && qmsg && !hasValidMediaKey(sourceMsg.message) && hasValidMediaKey(qmsg)) {
            sourceMsg = { ...sourceMsg, message: qmsg };
        }
        if (!sourceMsg && (qmsg || qid)) {
            const qParticipant = qctx.participant || qctx.participantPn || qctx.remoteJid || undefined;
            const ownIds = [ownerJid2, sock.user?.id, sock.user?.lid, sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid].filter(Boolean).map(jidNormalizedUser);
            const qKey = qid ? {
                remoteJid: qctx.remoteJid || jid,
                fromMe: qctx.fromMe === true || !!(qParticipant && ownIds.includes(jidNormalizedUser(qParticipant))),
                id: qid,
                ...(qParticipant && /@(g\.us|broadcast)$/.test(qctx.remoteJid || jid) ? { participant: qParticipant } : {})
            } : m.key;
            sourceMsg = { key: qKey, message: qmsg || {} };
        }
        const isEmptyMsg = !sourceMsg?.message || Object.keys(sourceMsg.message).length === 0;
        let quoted = isEmptyMsg ? { media: null, inner: {}, protoKey: null } : extractMedia(sourceMsg.message);

        // If the quoted view-once stub arrived empty or omitted the 32-byte
        // mediaKey, ask the primary phone for the original via Baileys'
        // placeholder resend API (PDO) before reporting it unavailable.
        let pdoTried = false;
        let pdoRecovered = false;
        if ((isEmptyMsg || (quoted.media && !hasValidMediaKey(sourceMsg.message))) && sourceMsg?.key?.id && typeof sock.requestPlaceholderResend === 'function') {
            pdoTried = true;
            try {
                const recovered = await resolveQuotedMedia(sock, sourceMsg, 8000);
                if (recovered && hasValidMediaKey(recovered.message)) {
                    sourceMsg = recovered;
                    quoted = extractMedia(sourceMsg.message);
                    pdoRecovered = true;
                }
            } catch { /* fall through to clear MEDIA_UNAVAILABLE / MEDIA_KEY_UNAVAILABLE below */ }
        }
        if (!sourceMsg?.message || Object.keys(sourceMsg.message).length === 0) {
            console.warn('[Cmd] vv empty quote:', { id: sourceMsg?.key?.id, chat: sourceMsg?.key?.remoteJid, fromMe: sourceMsg?.key?.fromMe, hadQmsg: Boolean(qmsg), pdoTried, pdoRecovered });
            throw Object.assign(new Error('WhatsApp did not deliver this message to the linked device. Open view-once media in WhatsApp on your phone, or ask the sender to resend it as ordinary media.'), { code: 'MEDIA_UNAVAILABLE' });
        }
        if (quoted.media && !hasValidMediaKey(sourceMsg.message)) {
            const mk = mediaKeyToBytes(quoted.media.mediaKey);
            console.warn('[Cmd] vv missing mediaKey:', {
                id: sourceMsg?.key?.id,
                chat: sourceMsg?.key?.remoteJid,
                fromMe: sourceMsg?.key?.fromMe,
                type: quoted.protoKey,
                msgKeys: Object.keys(sourceMsg.message || {}),
                mediaKeyLen: mk?.length || 0,
                hasUrl: Boolean(quoted.media.url),
                hasDirectPath: Boolean(quoted.media.directPath),
                pdoTried,
                pdoRecovered
            });
            throw Object.assign(new Error('WhatsApp did not provide the media key. Open view-once media on your phone, or ask the sender to resend it as ordinary media.'), { code: 'MEDIA_KEY_UNAVAILABLE' });
        }

        // Extract the media object from the message (unwraps
        // ephemeral/view-once/edited envelopes). Handles media that
        // only carries `directPath` (no `url`).
        const extracted = quoted;
        const inner = extracted.inner;
        const type = extracted.protoKey;

        const rawSender = qctx?.participant || qctx?.participantPn || sourceMsg.key?.participant ||
            (!isGroup && !sourceMsg.key?.fromMe ? (sourceMsg.key?.remoteJid || jid) : '');
        const senderJid = await mentionJidFor(sock, jid, rawSender, m);
        const senderNum = senderJid ? senderJid.split('@')[0] : '';
        // Only @-tag when the mention will actually render as the
        // person's name (resolvable phone jid). Otherwise fall back to
        // the quoted sender's profile name (never the owner's pushName).
        let resolvable = false;
        if (senderJid) {
            try { const { isLidUser } = await loadBaileys(); resolvable = !isLidUser(senderJid); }
            catch { resolvable = true; }
        }
        const attrText = resolvable ? `from @${senderNum}`
            : `from ${(sourceMsg.pushName || senderNum || 'unknown').replace(/@/g, '')}`;
        const attrMentions = resolvable ? [senderJid] : [];
        let payload;
        let kind = null;
        let file; // hoisted so the finally below can always clean up the temp media file
        if (type) {
            const media = extracted.media;
            if (!media) throw new Error('View-once media not found in the message.');
            kind = type === 'imageMessage' ? 'image'
                : (type === 'videoMessage' || type === 'ptvMessage') ? 'video'
                : type === 'audioMessage' ? 'audio'
                : type === 'stickerMessage' ? 'sticker' : 'document';
            const fullCaption = media.caption ? `${attrText}\n\n${media.caption}` : attrText;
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
                const thumb = media.jpegThumbnail;
                const thumbBuf = (kind === 'image' || kind === 'video') && thumb
                    ? (Buffer.isBuffer(thumb) ? thumb : (thumb instanceof Uint8Array ? Buffer.from(thumb) : (typeof thumb === 'string' ? Buffer.from(thumb, 'base64') : null)))
                    : null;
                if (thumbBuf && thumbBuf.length > 0) {
                    payload = {
                        image: thumbBuf,
                        caption: `${attrText} (preview)\n_(Full media was no longer available from WhatsApp)_` + (media.caption ? `\n\n${media.caption}` : ''),
                        mentions: attrMentions
                    };
                } else {
                    // Only map to the friendly "not available" message when
                    // the media really is unavailable — other errors (a
                    // missing media key, a decrypt failure) must keep their
                    // own reason so the cause is visible.
                    if (status === 404 || status === 410) {
                        throw new Error('Media is no longer available to this linked device. Ask the sender to resend it as ordinary media if you need a copy.');
                    }
                    throw e;
                }
            }
            if (!payload) {
                // (Samuel) reveals carry a light "from @user" attribution —
                // caption where the media supports one, companion line
                // otherwise (stickers and voice notes can't hold captions).
                if (kind === 'image') payload = { image: { url: file.path }, caption: fullCaption, mentions: attrMentions };
                else if (kind === 'video') payload = { video: { url: file.path }, caption: fullCaption, mentions: attrMentions };
                else if (kind === 'audio') payload = { audio: { url: file.path }, mimetype: media.mimetype || 'audio/mpeg', ptt: !!media.ptt };
                else if (kind === 'sticker') payload = { sticker: { url: file.path } };
                else payload = { document: { url: file.path }, mimetype: media.mimetype || 'application/octet-stream', fileName: media.fileName || `reveal-${Date.now()}`, caption: fullCaption, mentions: attrMentions };
            }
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
