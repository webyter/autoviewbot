'use strict';

module.exports = function createStatusProcessor(sock, baileys, logger, log = () => {}) {
    return async node => {
        const from = node.attrs?.from || '';
        // Group stories have their own content and moderation semantics.
        if (from.endsWith('@g.us') || from.endsWith('@newsletter')) return;
        const participant = node.attrs.participant || (from !== 'status@broadcast' ? from : null);
        if (!participant) throw new Error('Status has no author');
        const attrs = { ...node.attrs, from: 'status@broadcast', participant };
        if (node.attrs.sender_pn && !attrs.participant_pn) attrs.participant_pn = node.attrs.sender_pn;
        if (node.attrs.sender_lid && !attrs.participant_lid) attrs.participant_lid = node.attrs.sender_lid;
        const envelope = { ...node, tag: 'message', attrs };
        await sock.messageMutex.mutex(async () => {
            const me = sock.authState?.creds?.me;
            if (!me?.id) throw new Error('Account identity unavailable');
            const { fullMessage, decrypt } = baileys.decryptMessageNode(
                envelope, me.id, me.lid || '', sock.signalRepository, logger
            );
            await decrypt();
            // Always route contact stories as statuses, never as inbound DMs.
            fullMessage.key.remoteJid = 'status@broadcast';
            fullMessage.key.participant = participant;
            if (attrs.participant_pn && !fullMessage.key.participantAlt) fullMessage.key.participantAlt = attrs.participant_pn;
            baileys.cleanMessage(fullMessage, me.id, me.lid || '');
            if (!fullMessage.message) {
                logger.warn({ id: fullMessage.key.id, reason: fullMessage.messageStubParameters }, 'status content unavailable');
                // Retry receipts must go back to the original transport
                // sender. Include our keys immediately so a primary device
                // can recreate a missing Signal session on its first retry.
                await sock.sendRetryRequest(node, true);
            }
            const offline = node.attrs.offline;
            await sock.upsertMessage(fullMessage, offline && offline !== '0' && offline !== 'false' ? 'append' : 'notify');
            log('[Status] Transport content processed:', {
                id: fullMessage.key.id, chat: fullMessage.key.remoteJid,
                types: Object.keys(fullMessage.message || {})
            });
        });
    };
};
