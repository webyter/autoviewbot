'use strict';

const { canAutoReply } = require('../command-access');
const { ordinaryMedia, imageData } = require('../chat-media');
const { transcribeNote } = require('../media');
const { ownerName, groupPrompt, chatIntent } = require('../chat-identity');
const { commandContent, hasCommandPrefix } = require('../command-parser');
const quietPresence = require('../notification-presence');

async function handleAutoReply({
    sock, m, jid, type, rawMessage, Baileys, state, userSettings,
    jidNormalizedUser, resolveAuthorJid, loadBaileys, ai,
    acceptAI, aiReplyCooldown, aiRepliesInFlight, maxAiInFlight,
    aiReplyCooldownMs, batchState, isSocketActive, log = console
}) {
    const { askGroq, transcribeVoice, getGroqStatus } = ai;
    if (type !== 'notify' || m.key.fromMe !== false || userSettings.autoreply !== true) return;
    if (!/@(s\.whatsapp\.net|lid|c\.us|g\.us)$/.test(jid) || !getGroqStatus().configured) return;

    const { text: msgText, context } = commandContent(m.message);
    const isGroup = jid.endsWith('@g.us');
    if (m.message.imageMessage && !ordinaryMedia(rawMessage, 'imageMessage')) return;
    const audio = m.message.audioMessage;
    const voice = !msgText && !isGroup && userSettings.voiceNotes === true &&
        audio?.ptt === true && ordinaryMedia(rawMessage, 'audioMessage') && (audio.url || audio.directPath);
    const image = !isGroup && userSettings.imageAI === true && ordinaryMedia(rawMessage, 'imageMessage');
    if (!msgText && !voice && !image) return;

    const participant = isGroup ? (m.key.participant || m.participant || m.key.participantAlt) : undefined;
    if (isGroup && (!participant || !userSettings.groupChatAI)) return;
    const prompt = isGroup ? groupPrompt(msgText, context, state.creds?.me, sock.user, jidNormalizedUser) : msgText;
    if (isGroup && hasCommandPrefix(prompt, userSettings.commandPrefix)) return;
    if (!prompt && !voice && !image) return;

    const aiCooldownKey = ai.historyKey(jid, participant);
    if (!voice && !image) {
        const intent = chatIntent(prompt);
        if (intent !== 'reply') {
            const pendingReply = aiRepliesInFlight.get(aiCooldownKey);
            if (intent === 'end' && acceptAI(m.key) && pendingReply) pendingReply.cancelled = true;
            return;
        }
    }

    const request = { cancelled: false };
    const resolvedSender = await resolveAuthorJid(sock, participant ? { ...m.key, participant } : m.key);
    const eligible = () => !request.cancelled && isSocketActive() &&
        userSettings.autoreply === true && (!voice || userSettings.voiceNotes === true) &&
        (!image || userSettings.imageAI === true) && (!isGroup || userSettings.groupChatAI === true) &&
        canAutoReply(resolvedSender, userSettings);
    if (!eligible() || !acceptAI(m.key)) return;

    const nowTs = Date.now();
    const lastTs = aiReplyCooldown.get(aiCooldownKey) || 0;
    if (aiRepliesInFlight.has(aiCooldownKey) || aiRepliesInFlight.size >= maxAiInFlight) return;
    aiReplyCooldown.set(aiCooldownKey, nowTs);
    aiRepliesInFlight.set(aiCooldownKey, request);

    const prevAi = batchState.aiTail;
    const aiJob = prevAi.then(async () => {
        try {
            let chatInput = prompt;
            if (voice) {
                if (!quietPresence(userSettings.presence)) {
                    await sock.sendPresenceUpdate('recording', jid).catch(() => {});
                }
                const library = await loadBaileys();
                if (!eligible()) return;
                chatInput = await transcribeNote(sock, library, m,
                    blob => eligible() ? transcribeVoice(blob) : '');
                if (!chatInput || chatIntent(chatInput) !== 'reply' || !eligible()) return;
            }
            const waitMs = Math.max(batchState.delayDone ? 0 : 3000, aiReplyCooldownMs - (Date.now() - lastTs));
            if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
            batchState.delayDone = true;
            if (!eligible()) return;
            if (!quietPresence(userSettings.presence)) {
                try { await sock.sendPresenceUpdate('composing', jid); } catch {}
            }
            if (!eligible()) return;
            const picture = image ? await imageData(sock, Baileys, m) : null;
            if (!eligible()) return;
            const reply = await askGroq(jid, chatInput || 'Describe this picture briefly.', undefined, {
                image: picture,
                ownerName: ownerName(state.creds?.me?.name, sock.user?.name),
                instructions: userSettings.botInstructions || userSettings.persona,
                participant, eligible
            });
            if (reply && eligible()) {
                let replyOpts = { text: reply };
                if (voice && userSettings.voiceReplies === true) {
                    try {
                        const audioOut = await ai.speakReply(reply);
                        if (audioOut && userSettings.voiceReplies === true) {
                            replyOpts = { audio: audioOut, mimetype: 'audio/ogg; codecs=opus', ptt: true };
                        }
                    } catch { log.warn('[AutoReply] Voice unavailable. Using text.'); }
                    if (!eligible()) return;
                }
                if (isGroup) {
                    replyOpts.mentions = [resolvedSender || participant];
                }
                await sock.sendMessage(jid, replyOpts, { quoted: m });
                aiReplyCooldown.set(aiCooldownKey, Date.now());
                log.log('[AutoReply] Reply submitted');
            }
        } catch (err) {
            log.error('[AutoReply] Error:', err.message);
        } finally {
            aiRepliesInFlight.delete(aiCooldownKey);
            if (isSocketActive() && !quietPresence(userSettings.presence)) {
                try { await sock.sendPresenceUpdate('paused', jid); } catch {}
            }
        }
    }).finally(() => { batchState.jobs.delete(aiJob); });
    batchState.aiTail = aiJob;
    batchState.jobs.add(aiJob);
}

module.exports = { handleAutoReply };
