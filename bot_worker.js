/**
 * AutoViewer — Bot Worker
 * Handles individual WhatsApp connections and automation logic.
 */

// WhatsApp auth-state files are credentials: keep everything this worker
// writes private to the service user (inherited by forked children too).
process.umask(0o077);

const P = require('pino');
const fs = require('fs');
const path = require('path');
const { canAutoReply, groupRoster, participantSucceeded, samePhone } = require('./lib/command-access');
const { ordinaryMedia, imageData } = require('./lib/chat-media');
const { transcribeNote } = require('./lib/media');
const { ownerName, groupPrompt, chatIntent } = require('./lib/chat-identity');
const { createGroqAI } = require('./lib/groqAI');
const { commandContentStyle } = require('./lib/command-style');
const { RecoveryCache } = require('./lib/store');
// Dot-command engine — ported from the GitHub version (see commands.js header).
const makeHandleOwnerCommand = require('./commands');
const { commandContent, parseCommand, commandDeduper, hasCommandPrefix } = require('./lib/command-parser');
// Every call owns one account lifetime. Keep mutable state inside this scope.
function createAccount({ userId, phone, send, exit, initialSettings, loadLibrary = () => import('baileys') }) {
if (!/^[a-z0-9]{2,20}$/.test(userId)) throw new Error('Invalid account name');
const console = { log: logFwd, warn: logFwd, error: logFwd };
const acceptCommand = commandDeduper();
const acceptAI = commandDeduper(300000, 1024);
const activity = require('./lib/command-activity').createActivity(data => sendToParent({ type: 'ACTIVITY', data }));
// Keep settings and moderation operations serialized across the account.
// Slow work in one chat must not block basic replies in unrelated chats.
const { resolveCommand } = require('./lib/command-registry');
const settingsRequests = new Map();
const notificationReceipts = new Map();

let pendingPhoneNumber = phone ? String(phone).replace(/\D/g, '') : null;
let isPairingCodeRequested = false;
let pairingReadySocket = null;

const SESSION_BASE = process.env.SESSION_DIR || path.join(__dirname, 'session');
const sessionDir = path.join(SESSION_BASE, userId);
if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

const DB_PATH = path.join(SESSION_BASE, 'users.json');

let Baileys;
let jidNormalizedUser = (jid) => {
    if (!jid) return '';
    const [user, server] = String(jid).split('@');
    if (!server) return user;
    return `${user.split(':')[0]}@${server === 'c.us' ? 's.whatsapp.net' : server}`;
};

async function loadBaileys() {
    if (!Baileys) {
        Baileys = await loadLibrary();
        if (typeof Baileys.makeWASocket !== 'function' && typeof Baileys.default === 'function') Baileys = { ...Baileys, makeWASocket: Baileys.default };
        if (Baileys.jidNormalizedUser) jidNormalizedUser = Baileys.jidNormalizedUser;
    }
    return Baileys;
}

// Force IPv4 — Node.js v22 Happy Eyeballs breaks on some hosts with unreachable IPv6
const https = require('https');
let connectAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000 });

// Proxy Support (overrides IPv4 agent if set)
try {
    const proxyUrl = process.env.SOCKS5_PROXY || process.env.HTTPS_PROXY || process.env.PROXY || process.env.ALL_PROXY || '';
    if (proxyUrl) {
        if (proxyUrl.startsWith('socks')) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            connectAgent = new SocksProxyAgent(proxyUrl);
        } else {
            const { HttpsProxyAgent } = require('https-proxy-agent');
            connectAgent = new HttpsProxyAgent(proxyUrl);
        }
        console.log(`[Worker:${userId}] Using proxy: ${proxyUrl.replace(/\/\/.*@/, '//***@')}`);
    }
} catch (e) {
    process.stderr.write(`[Worker:${userId}] Proxy setup failed: ${e.message}\n`);
}

// Unwrap view-once wrappers so the inner media/text content is reachable
function unwrapContent(msg) {
    let m = msg;
    // Full envelope chain (audit M11): ephemeral/view-once/document-with-
    // caption/edited/group-mentioned wrappers all hide the real content.
    // Without this, ephemeral statuses collide to signature 'txt:' (dedup
    // suppresses reactions for the TTL) and anti-link/autoreply read empty
    // text. Mirrors lib/media.js unwrapMessage; loops are bounded.
    for (let i = 0; m && i < 8; i++) {
        if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
        else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
        else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
        else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
        else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
        else if (m.editedMessage?.message) m = m.editedMessage.message;
        else if (m.groupMentionedMessage?.message) m = m.groupMentionedMessage.message;
        else break;
    }
    return m;
}

// Resolve a LID (e.g. 123...@lid) to the contact's real phone jid.
// WhatsApp delivers the LID user's real PN alongside the key:
//   - statuses / 1:1 chats: key.remoteJidAlt
//   - groups:              key.participantAlt
// Fall back to Baileys' LID mapping store, then to the raw author jid.
// Results are memoized per-process — statuses arrive in bursts.
// IMPORTANT: only truthy results are cached. The mapping store returns null
// for not-yet-synced LIDs, and those resolve later (alt fields, history sync).
// Caching null would permanently skip the author AND keep the status never-viewed.
const _lidPnCache = new Map();
async function resolveAuthorJid(sock, key) {
    try {
        const { isLidUser, isPnUser, jidNormalizedUser } = await loadBaileys();
        let author = key.participant || (key.remoteJid !== 'status@broadcast' ? key.remoteJid : null);
        if (!author && key.participantAlt) author = key.participantAlt;
        if (!author && key.remoteJidAlt && key.remoteJidAlt !== 'status@broadcast') author = key.remoteJidAlt;
        if (!author) return null;
        const alt = key.participantAlt || (key.remoteJidAlt !== 'status@broadcast' ? key.remoteJidAlt : null);
        if (isLidUser(author)) {
            if (alt && isPnUser(alt)) {
                const norm = jidNormalizedUser(alt);
                _lidPnCache.set(author, norm);
                if (_lidPnCache.size > 500) { const firstKey = _lidPnCache.keys().next().value; _lidPnCache.delete(firstKey); }
                return norm;
            }
            if (_lidPnCache.has(author)) return _lidPnCache.get(author);
            if (sock.signalRepository?.lidMapping?.getPNForLID) {
                const res = await sock.signalRepository.lidMapping.getPNForLID(author);
                if (res) {
                    const norm = jidNormalizedUser(res);
                    _lidPnCache.set(author, norm);
                    if (_lidPnCache.size > 500) { const firstKey = _lidPnCache.keys().next().value; _lidPnCache.delete(firstKey); }
                    return norm;
                }
            }
            return null;
        }
        return jidNormalizedUser(author);
    } catch { return null; }
}

// Function to thoroughly mark a status broadcast as viewed:
// 1. Sends explicit 'read' receipt to status author so contact sees user in "Viewed by"
// 2. Sends explicit 'read-self' receipt so user's phone marks status viewed in Updates tab
// 3. Sends 'played' receipt for media stories (videos/audios)
// 4. Calls Baileys native readMessages with raw m.key and candidate author key
async function markStatusAsViewed(sock, m) {
    if (!sock || !m?.key?.id || m.key.remoteJid !== 'status@broadcast') return false;
    const statusId = m.key.id;
    let sent = false;

    const selfJid = sock.authState?.creds?.me?.id ? jidNormalizedUser(sock.authState.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
    const selfLid = sock.authState?.creds?.me?.lid ? jidNormalizedUser(sock.authState.creds.me.lid) : (sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null);

    const rawParticipant = m.key.participant || m.participant || (m.key.fromMe ? (selfLid || selfJid) : null);
    if (!m.key.participant && rawParticipant) m.key.participant = rawParticipant;
    const authorJid = await resolveAuthorJid(sock, m.key).catch(() => null) || (m.key.fromMe ? selfJid : null);

    const candidates = Array.from(new Set([
        rawParticipant,
        authorJid,
        m.key.remoteJidAlt,
        m.key.participantAlt,
        m.key.fromMe ? selfJid : null,
        m.key.fromMe ? selfLid : null
    ].filter(j => j && j !== 'status@broadcast' && !j.endsWith('@g.us'))));

    if (!candidates.length) return false;

    // 1. Direct receipts for all candidate representations of the participant
    for (const p of candidates) {
        // Read receipt: signals the author's device that status was viewed
        try {
            if (typeof sock.sendReceipt === 'function') {
                await sock.sendReceipt('status@broadcast', p, [statusId], 'read');
                sent = true;
            }
        } catch (e) {
            console.error(`[Status] sendReceipt (read) to ${p.split('@')[0]} failed:`, e.message);
        }

        // Read-self receipt: ONLY for own statuses.
        // For external contacts, sending read-self overwrites the public 'read'
        // receipt on WhatsApp servers, turning the view anonymous (hiding from the viewer list).
        if (m.key.fromMe) {
            try {
                if (typeof sock.sendReceipt === 'function') {
                    await sock.sendReceipt('status@broadcast', p, [statusId], 'read-self');
                }
            } catch (e) {
                console.error(`[Status] sendReceipt (read-self) to ${p.split('@')[0]} failed:`, e.message);
            }
        }

        // Played receipt for media statuses (videos/audios)
        const isMedia = Boolean(m.message?.videoMessage || m.message?.audioMessage);
        if (isMedia) {
            try {
                if (typeof sock.sendReceipt === 'function') {
                    await sock.sendReceipt('status@broadcast', p, [statusId], 'played');
                }
            } catch (e) {}
        }
    }

    // 2. Native Baileys readMessages with fromMe: false
    // (Baileys' aggregateMessageKeysNotFromMe discards keys with fromMe: true,
    // so we pass fromMe: false to ensure the receipt is dispatched)
    const baseKey = {
        remoteJid: 'status@broadcast',
        id: statusId,
        fromMe: false,
        participant: m.key.participant || candidates[0]
    };

    try {
        await sock.readMessages([baseKey]);
        sent = true;
    } catch (e) {
        console.error('[Status] readMessages (baseKey) failed:', e.message);
    }

    // 3. Native Baileys readMessages with resolved authorJid if different from participant
    if (authorJid && authorJid !== baseKey.participant) {
        try {
            await sock.readMessages([{ ...baseKey, participant: authorJid }]);
            sent = true;
        } catch (e) {
            console.error('[Status] readMessages (author key) failed:', e.message);
        }
    }

    return sent;
}

// Fingerprint a message's content — used to dedup status delete alerts.
// WhatsApp re-delivers unviewed statuses with FRESH key ids but the same
// media/text, so one deleted status can otherwise alert N times.
function msgSignature(msg) {
    const c = unwrapContent(msg.message) || {};
    if (c.imageMessage) return 'img:' + (c.imageMessage.mediaKey || c.imageMessage.url || c.imageMessage.fileLength || '');
    if (c.videoMessage) return 'vid:' + (c.videoMessage.mediaKey || c.videoMessage.url || c.videoMessage.fileLength || '');
    if (c.audioMessage) return 'aud:' + (c.audioMessage.mediaKey || c.audioMessage.url || c.audioMessage.fileLength || '');
    if (c.documentMessage) return 'doc:' + (c.documentMessage.mediaKey || c.documentMessage.url || c.documentMessage.fileName || '');
    if (c.stickerMessage) return 'stk:' + (c.stickerMessage.mediaKey || c.stickerMessage.url || '');
    return 'txt:' + (c.conversation || c.extendedTextMessage?.text || c.conversationMessage?.message || '');
}

async function prepareRecoveredContent(sock, oldMsg, displayJid, isStatus) {
    const content = unwrapContent(oldMsg.message) || {};
    const who = displayJid ? displayJid.split('@')[0] : 'unknown';
    const mentions = displayJid ? [displayJid] : undefined;
    const mediaType = content.imageMessage ? 'image'
        : content.videoMessage ? 'video'
        : content.audioMessage ? 'audio'
        : content.stickerMessage ? 'sticker'
        : content.documentMessage ? 'document'
        : null;
    if (mediaType) {
        // Media is ENCRYPTED on WhatsApp's servers — fetching the raw url
        // returns ciphertext that WhatsApp rejects as invalid media on
        // re-upload. Must download + decrypt.
        // Use lib/media: it handles directPath-only media and re-requests the
        // media from the sender's device on 404/410.
        const { downloadMediaToFile, extractMedia } = require('./lib/media');
        const ex = extractMedia(oldMsg.message);
        const protoKey = ex.protoKey || `${mediaType}Message`;
        const BaileysMod = await loadBaileys();
        let file = null;
        try {
            file = await downloadMediaToFile(sock, BaileysMod, {
                key: oldMsg.key,
                media: ex.media || content[protoKey],
                protoKey,
                timeoutMs: 15000
            });
            const msg = { [mediaType]: { url: file.path } };
            if (mediaType === 'image' || mediaType === 'video') {
                const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || '';
                msg.caption = (isStatus ? `📌 *Recovered status* from @${who}` : '') + (origCaption ? (isStatus ? '\n' : '') + origCaption : '');
                if (mentions) msg.mentions = mentions;
            } else if (mediaType === 'audio') {
                msg.mimetype = content.audioMessage?.mimetype || 'audio/mpeg';
                msg.ptt = !!content.audioMessage?.ptt;
            } else if (mediaType === 'document') {
                msg.mimetype = content.documentMessage?.mimetype || 'application/octet-stream';
                msg.fileName = content.documentMessage?.fileName || 'recovered';
            }
            return { msg, cleanup: () => file?.cleanup?.() };
        } catch (downloadErr) {
            console.error(`[Anti-Delete] Media download failed for ${who}:`, downloadErr.message);
            // Fallback: Check if embedded jpegThumbnail exists in the media object
            const rawMedia = ex.media || content[protoKey] || {};
            const thumb = rawMedia.jpegThumbnail;
            if (thumb && (mediaType === 'image' || mediaType === 'video')) {
                const thumbBuf = Buffer.isBuffer(thumb) ? thumb : (typeof thumb === 'string' ? Buffer.from(thumb, 'base64') : null);
                if (thumbBuf && thumbBuf.length > 0) {
                    const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || '';
                    const caption = `📌 *Recovered ${isStatus ? 'status' : 'media'} (preview)* from @${who}\n_(Full media was already removed from WhatsApp servers)_` + (origCaption ? `\n\n${origCaption}` : '');
                    return { msg: { image: thumbBuf, caption, mentions }, cleanup: null };
                }
            }
            const origCaption = content.imageMessage?.caption || content.videoMessage?.caption || content.documentMessage?.caption || '';
            if (origCaption) {
                return { msg: { text: `📌 *Recovered ${isStatus ? 'status' : 'message'} (caption)* from @${who}\n\n${origCaption}`, mentions }, cleanup: null };
            }
            return { raw: oldMsg, cleanup: null };
        }
    }
    const txt = content.conversation || content.extendedTextMessage?.text || content.conversationMessage?.message || '';
    if (txt) {
        const msg = { text: (isStatus ? `📌 *Recovered status* from @${who}\n\n` : '') + txt };
        if (mentions) msg.mentions = mentions;
        return { msg, cleanup: null };
    }
    // Unknown type — fall back to forwarding the raw original
    return { raw: oldMsg, cleanup: null };
}

const copyNForward = require('./lib/forward');

// Benign libsignal noise: "Bad MAC" = a decryption retry that WhatsApp
// automatically re-delivers. It self-heals and just floods the log.
const BENIGN_PATTERNS = [/Decrypted.*closed session/, /Closing open session/];

// JIDs whose stale Signal session was already healed this worker lifetime.
// One heal attempt per JID — a broken session either heals on the first
// forced key exchange or the problem isn't a stale session.
const healedSessions = new Set();
function logFwd(...args) {
    try {
        // Join ALL arguments: console.error('x', e.message) is the common
        // shape and forwarding only the first arg silently dropped the
        // error detail (errors showed up as "reveal failed:" with no reason).
        const str = args.map(a => {
            if (a instanceof Error) return a.stack || a.message || String(a);
            if (typeof a === 'object' && a !== null) {
                try { return JSON.stringify(a); } catch { return String(a); }
            }
            return String(a);
        }).join(' ');
        if (BENIGN_PATTERNS.some(p => p.test(str))) return;
        send({ type: 'LOG', data: str });
    } catch {}
}

const { WORKER_SETTINGS_KEYS: SETTINGS_KEYS, DEFAULT_REACTIONS, workerSettingsPayload } = require('./lib/worker-settings');
let userSettings = {
    autoreply: false,
    autostatus: true,
    statusReact: true,
    antiTagStatus: false,
    antivv: true,
    antilink: false,
    groupAdmin: false,
    groupChatAI: false,
    voiceNotes: false, imageAI: false, voiceReplies: false,
    commandPrefix: '.',
    reactEmojis: DEFAULT_REACTIONS.join(','),
    presence: 'auto',
    mode: 'self',       // owner only, private with admins, or public
    anticall: false,
    botName: '',
    botInstructions: '',
    // Command-managed settings (dot commands, ported from GitHub version)
    allow: [],      // ChatAI allowlist (numbers). Empty = reply to everyone.
    block: [],      // ChatAI blocklist (numbers). Always wins over allow.
    persona: '',    // owner-defined persona text for ChatAI (max 300 chars)
    admins: [],     // trusted numbers that may run bot commands
};

function applySettings(settings) {
    const previousPersona = userSettings.botInstructions || userSettings.persona;
    const wasEnabled = userSettings.autoreply;
    for (const key of SETTINGS_KEYS) {
        if (Object.hasOwn(settings, key) && settings[key] !== undefined) userSettings[key] = settings[key];
    }
    if (previousPersona !== (userSettings.botInstructions || userSettings.persona) ||
        (wasEnabled && !userSettings.autoreply)) ai.clearAllHistory();
}

function refreshSettings() {
    if (initialSettings) return;
    try {
        if (fs.existsSync(DB_PATH)) {
            const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
            if (db[userId]) {
                applySettings(workerSettingsPayload(db[userId]));
                userSettings.mode = require('./lib/command-access').accessMode(db[userId]);
            }
        }
    } catch (e) {
        console.error(`[Worker:${userId}] Settings Refresh Error:`, e.message);
    }
}

function sendToParent(msg) {
    try { send(msg); } catch {}
}

const ai = createGroqAI();
const { askGroq, clearHistory, transcribeVoice, getGroqStatus } = ai;
const handleOwnerCommand = makeHandleOwnerCommand({
    userSettings,
    sendToParent,
    persistSettings: changes => new Promise(resolve => {
        if (shuttingDown || settingsRequests.size >= 8) return resolve(false);
        const requestId = require('node:crypto').randomUUID();
        const timer = setTimeout(() => { settingsRequests.delete(requestId); resolve(false); }, 10000);
        settingsRequests.set(requestId, { resolve, timer });
        try { send({ type: 'UPDATE_SETTINGS', changes, requestId }, err => { if (err) { clearTimeout(timer); settingsRequests.delete(requestId); resolve(false); } }); }
        catch { clearTimeout(timer); settingsRequests.delete(requestId); resolve(false); }
    }),
    loadBaileys,
    clearHistory,
    getCurrentSocket: () => currentSocket,
    getStatusStore: () => _statusStoreFacade,
    getMsgStore: () => _msgStoreFacade,
    markStatusAsViewed: (sock, m) => markStatusAsViewed(sock, m),
    getOwnerJid: () => _ownerJid,
    copyNForward: require('./lib/forward'),
    historyKey: ai.historyKey
});

const _msgStoreFacade = {
    has: id => _recoveryCache.hasMessage(id),
    get: id => _recoveryCache.getMessage(id)
};
const _statusStoreFacade = {
    get size() { return _recoveryCache.statuses.size; },
    has: id => _recoveryCache.hasStatus(id),
    get: id => _recoveryCache.getStatus(id),
    values: () => _recoveryCache.statusEntries()
};

let presenceTimer = null;       // presence re-assert for typing/recording + online
let pokeTimer = null;           // single pending delayed presence poke
let lastChatJid = null;         // most recent 1:1 chat, target for typing/recording
let lastReactAt = 0;            // batch-wide throttle for status reactions

function clearPresence() {
    if (presenceTimer) {
        clearInterval(presenceTimer);
        presenceTimer = null;
    }
    if (pokeTimer) {
        clearTimeout(pokeTimer);
        pokeTimer = null;
    }
}

// Immediate presence push (used when a new chat messages the bot, so typing
// shows up instantly instead of waiting for the next presence push).
function pokePresence(sock) {
    if (!sock) return;
    const mode = userSettings.presence || 'auto';
    if (mode === 'typing' || mode === 'recording') {
        const jid = lastChatJid;
        if (!jid) return;
        const action = mode === 'typing' ? 'composing' : 'recording';
        sock.sendPresenceUpdate(action, jid)
            .then(() => console.log(`[Presence] ${action} -> ${jid.split('@')[0]}`))
            .catch(e => console.error('[Presence] Error:', e.message));
    } else if (mode === 'online') {
        if (sock.authState?.creds?.me && !sock.authState.creds.me.name) {
            sock.authState.creds.me.name = sock.user?.name || userSettings.botName || 'WhatsApp User';
        }
        sock.sendPresenceUpdate('available')
            .catch(e => console.error('[Presence] Error:', e.message));
    }
}

function applyPresence(sock) {
    clearPresence();
    if (!sock) return;
    const mode = userSettings.presence || 'auto';

    // Ensure Baileys has a name in creds.me so sendPresenceUpdate won't reject available/unavailable
    if (sock.authState?.creds?.me && !sock.authState.creds.me.name) {
        sock.authState.creds.me.name = sock.user?.name || userSettings.botName || 'WhatsApp User';
    }

    if (mode === 'typing' || mode === 'recording') {
        // WhatsApp 'composing'/'recording' are per-chat and require a target jid.
        // Only run once a real 1:1 chat has messaged us (lastChatJid) — the poke
        // on incoming messages handles the first chat. Pushing to our own jid
        // at startup is useless.
        const jid = lastChatJid;
        if (!jid) return;
        const action = mode === 'typing' ? 'composing' : 'recording';
        // Single poke — WhatsApp auto-expires the indicator after ~15s.
        // Deliberately NOT re-asserted: perpetual typing in a chat makes
        // WhatsApp treat it as "active on another device" and mute the
        // owner's phone notifications for that chat.
        sock.sendPresenceUpdate(action, jid)
            .catch(e => console.error('[Presence] Error:', e.message));
    } else if (mode === 'online' || mode === 'available') {
        const push = async () => {
            try { await sock.sendPresenceUpdate('available'); } catch (e) { console.error('[Presence] Error:', e.message); }
        };
        push();
        // Re-assert 'available' continuously so no reconnect, race, or
        // server-side expiry can ever leave the account showing as offline.
        presenceTimer = setInterval(push, 25000);
        if (presenceTimer.unref) presenceTimer.unref();
    } else {
        const push = async () => {
            try { await sock.sendPresenceUpdate('unavailable'); } catch (e) { console.error('[Presence] Error:', e.message); }
        };
        push();
        // Reassert inactive presence after activity/reconnects, including an
        // online -> auto settings change. Doing nothing leaves the companion
        // active and can suppress notifications on the primary phone.
        presenceTimer = setInterval(push, 25000);
        if (presenceTimer.unref) presenceTimer.unref();
        console.log('[Presence] Phone notifications: companion kept unavailable');
    }
}
async function triggerPairingCode(sock, phone) {
    if (!sock || sock !== currentSocket || sock !== pairingReadySocket || !phone ||
        phone !== pendingPhoneNumber || isPairingCodeRequested || hasSession ||
        sock.authState?.creds?.registered) return;
    isPairingCodeRequested = true;
    try {
        const code = await sock.requestPairingCode(phone);
        if (currentSocket !== sock || pendingPhoneNumber !== phone || hasSession) return;
        sendToParent({ type: 'PAIRING_CODE', code, phone });
        console.log(`[Worker:${userId}] Pairing code generated`);
    } catch (e) {
        if (currentSocket !== sock || pendingPhoneNumber !== phone) return;
        isPairingCodeRequested = false;
        console.error(`[Worker:${userId}] Pairing code request failed`);
        sendToParent({ type: 'ERROR', code: 500, message: 'Could not generate pairing code. Retry in a moment.' });
    }
}

async function receive(msg) {
    if (shuttingDown) return;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'UNLINK') {
        const sock = currentSocket;
        let ok = false;
        try {
            if (sock?.logout) { await sock.logout(); ok = true; }
        } catch { /* The manager still removes local credentials after exit. */ }
        sendToParent({type:'UNLINK_RESULT', ok});
        return;
    }
    if (msg.type === 'SETTINGS_ACK') {
        const request = settingsRequests.get(msg.requestId);
        if (!request) return;
        clearTimeout(request.timer);
        settingsRequests.delete(msg.requestId);
        request.resolve(msg.ok === true);
        if (msg.ok && msg.settings) {
            applySettings(msg.settings);
            if ('presence' in msg.settings && currentSocket) applyPresence(currentSocket);
        }
        return;
    }
    if (msg.type === 'SEND_NOTIFICATION') {
        const text = msg.text || '';
        const ownerJid = _ownerJid || (currentSocket?.authState?.creds?.me?.id ? jidNormalizedUser(currentSocket.authState.creds.me.id) : null);
        if (currentSocket && ownerJid && text) {
            // Register before sending because an acknowledgement can arrive during relay.
            const sock = currentSocket;
            let messageId;
            try {
                messageId = Baileys.generateMessageIDV2(sock.user?.id);
                if (notificationReceipts.size >= 256) notificationReceipts.delete(notificationReceipts.keys().next().value);
                notificationReceipts.set(messageId, { id: msg.notificationId, expires: Date.now() + 3600000 });
                await sock.sendMessage(ownerJid, { text }, { messageId });
            } catch (e) {
                notificationReceipts.delete(messageId);
                console.error(`[Worker:${userId}] Notification send failed:`, e.message);
            }
        }
        return;
    }
    if (msg.type === 'REQUEST_PAIRING_CODE') {
        // A new pairing attempt requires a fresh worker, not mutation of an
        // in-flight WhatsApp registration on the current socket.
        return;
    }
    if (msg.type !== 'SETTINGS' || !msg.settings || typeof msg.settings !== 'object') return;
    applySettings(msg.settings);
    if ('presence' in msg.settings && currentSocket) {
        applyPresence(currentSocket);
    }
    sendToParent({ type: 'LOG', data: 'Settings updated' });
}


// Managed workers receive only their own settings. Standalone workers use the file.
if (initialSettings) {
    for (const key of SETTINGS_KEYS) {
        if (Object.hasOwn(initialSettings, key)) userSettings[key] = initialSettings[key];
    }
} else refreshSettings();

let retryCount = 0;
const MAX_RETRIES = 15;
const BASE_DELAY = 2000;
const QR_RETRY_DELAY = 15000; // 15s between QR retries (no session yet)
const { rateLimitDelay } = require('./lib/backoff');
let rateLimitAttempts = 0;
let hasSession = false; // set to true once we've had a successful login

let starting = false;
let startingTimer = null;
let reconnectTimer = null;
let replayTimer = null;
let currentSocket = null;
let shuttingDown = false;
let pendingCredentialWrites = Promise.resolve();
const keyWrites = new Set();
let _ownerJid = null;           // linked account's real PN jid (LID-safe), set in start()

// Hoisted state that survives reconnect cycles
// A single bounded snapshot serves live lookups and recovery after restart.
let recoveryCacheLoaded = false;
const _recoveryCache = new RecoveryCache({
    file: path.join(sessionDir, 'recovery-cache.json'),
    log: (m) => console.log(`[Worker:${userId}] RecoveryCache: ${m}`)
});
const _revokedIds = new Set();     // already-alerted delete ids (revokes re-deliver)
const _alertedStatus = new Map();  // status content signature -> ts (same status re-delivers with fresh ids)
const STATUS_ALERT_TTL = 60 * 60 * 1000; // dedup window for one status' delete alert
const _reactedStatus = new Map();  // status content signature -> ts (one reaction per unique status)
const STATUS_REACT_TTL = 60 * 60 * 1000; // dedup window for one status reaction
const antilinkWarns = new Map(); // anti-link: "jid:sender" -> strike count (1-2=warned, 3=kick)
const aiReplyCooldown = new Map(); // cooldown key -> last reply timestamp
const aiRepliesInFlight = new Map();
const MAX_AI_IN_FLIGHT = 2;
const AI_REPLY_COOLDOWN_MS = 4000;
const cleanupTimer = setInterval(() => {
    const now = Date.now();
    _recoveryCache.purgeExpired();
    for (const [key, row] of antilinkWarns) if (row.expires <= now) antilinkWarns.delete(key);
    for (const [k, t] of aiReplyCooldown) if (now - t > 60000) aiReplyCooldown.delete(k);
}, 60000).unref?.();


// Periodic in-memory cache purge (every 2 days) so long-running bots don't
// accumulate message/LID/heal state forever. Purely in-memory: auth/session
// files and settings are untouched, so the bot stays linked and connected.
const CACHE_PURGE_MS = 2 * 24 * 60 * 60 * 1000;
const cachePurgeTimer = setInterval(() => {
    _lidPnCache.clear();
    healedSessions.clear();
    _revokedIds.clear();
    _alertedStatus.clear();
    _reactedStatus.clear();
    console.log(`[Worker:${userId}] Cache purge complete (2-day interval).`);
}, CACHE_PURGE_MS);
cachePurgeTimer.unref();

async function start() {
    if (starting || shuttingDown) return;
    starting = true;
    // Announce life immediately — prevents the manager's startup watchdog
    // from killing a slow-but-healthy worker (overloaded host, session-less
    // account waiting for its first QR, slow WA version fetch, ...)
    sendToParent({ type: 'STATUS', status: 'connecting', newAttempt: true });
    clearTimeout(startingTimer);
    startingTimer = setTimeout(() => {
        if (shuttingDown || !starting) return;
        sendToParent({ type: 'CRASH', kind: 'startup', message: 'No WhatsApp connection or pairing challenge within 90 seconds.' });
        void stop(1);
    }, 90000);

    const Baileys = await loadBaileys();
    if (shuttingDown) return;
    const { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, isJidNewsletter, proto } = Baileys;

    // Reload settings in case they changed while we were disconnected
    refreshSettings();

    // Restore the durable recovery cache (media that arrived before the last
    // restart is still recoverable — WhatsApp keeps it on the sender's device).
    if (!recoveryCacheLoaded) {
        recoveryCacheLoaded = true;
        try { _recoveryCache.load(); } catch (e) { console.error('[RecoveryCache] load failed:', e.message); }
    }

    // Use the protocol version bundled by the supported library.
    console.log(`[Worker:${userId}] Using bundled Baileys protocol version`);

    // Cancel any pending reconnect
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    // Clean up old socket if hanging
    if (currentSocket) {
        const previous = currentSocket;
        currentSocket = null;
        try { previous.ev?.removeAllListeners(); } catch {}
        try { await previous.end(undefined); } catch {}
        if (shuttingDown) return;
    }

    // Baileys owns key lifetimes. Last modification time cannot establish
    // whether a session or pre-key is still required by another device.
    await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
    if (shuttingDown) return;
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    if (shuttingDown) return;

    // A replacement may start in this process immediately after stop. Wait
    // for queued Signal key writes and reject late writes from a retired socket.
    let retired = false;
    if (state.keys?.set) {
        const saveKeys = state.keys.set.bind(state.keys);
        state.keys.set = async changes => {
            if (shuttingDown || retired) throw new Error('Account socket has stopped');
            const pending = saveKeys(changes);
            keyWrites.add(pending);
            try { return await pending; } finally { keyWrites.delete(pending); }
        };
    }

    // Detect if we have an existing session (previously logged in)
    hasSession = require('./lib/account-policy').linkedCredentials(state.creds);
    pairingReadySocket = null;
    isPairingCodeRequested = false;

    const sockOptions = {
        // Keep receive/decryption failures visible; a live socket alone does
        // not mean incoming statuses are reaching the automation handlers.
        logger: process.env.BAILEYS_PRESENCE_DIAGNOSTICS === '1'
            ? P({ level: 'trace' }, require('./lib/presence-diagnostics')(process.stderr))
            : P({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' }, process.stderr),
        auth: state,
        agent: connectAgent,
        browser: Browsers.ubuntu('Chrome'),
        mobile: false,
        markOnlineOnConnect: userSettings.presence === 'online',
        syncFullHistory: false,
        defaultQueryTimeoutMs: 60000,
        connectTimeoutMs: 60000,
        // Raised from 15000 -> 60000. Baileys closes the socket itself
        // (DisconnectReason.connectionLost / 408) when no WS message is
        // received within keepAliveIntervalMs+5000. A 15s interval makes that
        // threshold only 20s — any brief network stall on the VPS<->WA path trips
        // it and self-closes the connection. 60000 raises the tolerance to 65s
        // (still far below any ~90s NAT idle timeout, and pings remain frequent
        // enough to keep the socket alive), absorbing transient stalls without
        // a full reconnect cycle.
        keepAliveIntervalMs: 60000,
        maxRetries: 5,
        qrTimeout: 120000
    };

    const sock = makeWASocket(sockOptions);
    require('./lib/creds-presence-guard')(sock, state);
    require('./lib/status-ack')(sock, console.log,
        require('./lib/status-content')(sock, Baileys, sockOptions.logger, console.log));
    sock.ws.on('CB:ib,,offline_preview', (node) => {
        const preview = node.content?.find?.(child => child.tag === 'offline_preview');
        console.log('[Connection] Offline queue preview:', preview?.attrs || node.attrs);
        const pending = Number(preview?.attrs?.count);
        // rc14 requests only 100 items, even when the server advertises a
        // larger backlog. Ask for the advertised queue so live delivery can
        // resume; cap each request to avoid an unbounded reconnect burst.
        if (Number.isSafeInteger(pending) && pending > 100) {
            const count = Math.min(pending, 5000);
            sock.sendNode({ tag: 'ib', attrs: {}, content: [
                { tag: 'offline_batch', attrs: { count: String(count) } }
            ] }).then(() => console.log(`[Connection] Requested offline backlog: ${count}`))
                .catch(err => console.error('[Connection] Offline backlog request failed:', err.message));
        }
    });
    sock.ws.on('CB:ib,,offline', () => {
        console.log('[Connection] Offline queue completed');
    });

    sock.ev.on('creds.update', () => {
        if (shuttingDown || retired || currentSocket !== sock) return;
        pendingCredentialWrites = pendingCredentialWrites.then(() => saveCreds()).catch(e => {
            console.error('Failed to save credentials:', e.message);
            sendToParent({ type: 'ERROR', code: 500, message: 'Could not save WhatsApp credentials. Check disk permissions and space.' });
        });
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (shuttingDown || retired || currentSocket !== sock) return;
        if (qr) {
            clearTimeout(startingTimer);
            startingTimer = null;
            pairingReadySocket = sock;
            if (pendingPhoneNumber && !hasSession && !sock.authState?.creds?.registered) {
                void triggerPairingCode(sock, pendingPhoneNumber);
            } else {
                sendToParent({ type: 'QR', qr });
            }
        } else if (connection === 'connecting') {
            sendToParent({ type: 'STATUS', status: 'connecting' });
        }

        if (connection === 'close') {
            retired = true;
            pairingReadySocket = null;
            isPairingCodeRequested = false;
            clearTimeout(startingTimer);
            startingTimer = null;
            clearTimeout(replayTimer);
            // Retire this socket before draining writes. No late callbacks
            // may re-open the old connection or alter replacement credentials.
            currentSocket = null;
            await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
            if (shuttingDown) return;
            clearPresence();
            lastChatJid = null; // don't poke a pre-reconnect chat as 'typing'
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = (statusCode !== DisconnectReason.loggedOut);
            
            sendToParent({ type: 'STATUS', status: 'offline' });
            console.log('[Connection] Closed, code ' + (statusCode || 'unknown'));

            const retry = delay => {
                if (shuttingDown) return;
                activity.retry(statusCode, delay);
                starting = false;
                clearTimeout(reconnectTimer);
                reconnectTimer = setTimeout(launch, delay);
            };
            const isRateLimited = statusCode === 405 || statusCode === 429;
            currentSocket = null;
            if (isRateLimited) {
                // 405 is a connection rejection, not proof of rate limiting.
                // Treat both codes conservatively and keep existing credentials.
                const retryAfter = lastDisconnect?.error?.output?.headers?.['retry-after'];
                const delay = rateLimitDelay(++rateLimitAttempts, retryAfter);
                sendToParent({ type: 'ERROR', code: statusCode, retryAt: Date.now() + delay,
                    message: 'WhatsApp temporarily rejected the connection. Waiting before retrying.' });
                console.log(`[Connection] Rejected (${statusCode}); retry scheduled after ${Math.ceil(delay / 1000)}s`);
                retry(Math.min(delay, 2147483647));
                return;
            }
            
            if (shouldReconnect && retryCount < MAX_RETRIES) {
                retryCount++;
                let base;
                if (!hasSession) {
                    // No session yet (QR not scanned) — longer delay between QR retries
                    base = Math.min(QR_RETRY_DELAY * retryCount, 60000);
                } else {
                    // Was connected before — shorter backoff for network issues
                    base = Math.min(BASE_DELAY * Math.pow(2, retryCount - 1), 30000);
                }
                const jitter = 0.75 + Math.random() * 0.5;
                const delay = Math.round(base * jitter);
                console.log(`Connection lost. Reconnecting in ${delay/1000}s (attempt ${retryCount}/${MAX_RETRIES})...`);
                retry(delay);
            } else if (shouldReconnect) {
                console.log(`Max retries (${MAX_RETRIES}) reached; backing off without deleting credentials.`);
                if (!hasSession) {
                    // A transient failed link does not justify deleting user data.
                    retryCount = 0;
                    retry(60000);
                } else {
                    // Transient server/network close with a VALID session
                    // (428 "in favor of incoming prekey bundle" / 408 from a
                    // dropped WA WebSocket). Caused by host/WA, not auth
                    // failure. Do NOT exit: a new process issues a new prekey
                    // bundle that WA 428s the dropped session for, amplifying
                    // the disconnect loop and churning the worker every ~11 min
                    // (each refork ~ MAX_RETRIES*~45s). Back off and keep
                    // reconnecting in-process at a throttled interval instead.
                    console.log(`Max retries reached on transient disconnect (${statusCode}) — backing off 30s and continuing.`);
                    retry(30000);
                }
            } else {
                console.log('Logged out. Clearing session for fresh re-link.');
                try {
                    const files = fs.readdirSync(sessionDir);
                    for (const f of files) {
                        fs.rmSync(path.join(sessionDir, f), { recursive: true, force: true });
                    }
                } catch (e) {
                    console.error('Failed to clear session:', e.message);
                }
                sendToParent({ type: 'LOGGED_OUT' });
                void stop(0, true);
            }
        } else if (connection === 'open') {
            await pendingCredentialWrites;
            if (currentSocket !== sock) return;
            pairingReadySocket = null;
            clearTimeout(startingTimer);
            startingTimer = null;
            starting = false;
            retryCount = 0;
            hasSession = true;
            pendingPhoneNumber = null;
            isPairingCodeRequested = false;
            rateLimitAttempts = 0;
            activity.connected();
            sendToParent({ type: 'STATUS', status: 'online' });
            console.log(`[Connection] Online at ${new Date().toISOString()}`);
            // Apply configured presence (none/online/typing/recording)
            applyPresence(sock);

            // Catch up on active statuses loaded from the recovery cache
            if (userSettings.autostatus !== false && _recoveryCache) {
                clearTimeout(replayTimer);
                replayTimer = setTimeout(async () => {
                    try {
                        const now = Date.now();
                        for (const s of _recoveryCache.statusEntries()) {
                            if (currentSocket !== sock || userSettings.autostatus === false) break;
                            if (s && s.key && s.key.remoteJid === 'status@broadcast') {
                                const ageMs = now - (s.ts || 0);
                                if (ageMs <= 24 * 60 * 60 * 1000) {
                                    await markStatusAsViewed(sock, s).catch(() => {});
                                }
                            }
                        }
                    } catch (e) {
                        console.error('[Status] Cache replay error:', e.message);
                    }
                }, 3000);
            }
            // Fetch profile picture — use the REAL phone jid, not sock.user.id
            // (which is the LID on these accounts and returns no picture)
            try {
                const selfJid = state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
                // Expose the real PN jid to the dot-command engine (.save/.vv
                // destination) — sock.user.id alone is a LID on these accounts.
                if (state.creds?.me?.id) _ownerJid = jidNormalizedUser(state.creds.me.id);
                sendToParent({
                    type: 'ACCOUNT_INFO',
                    phone: selfJid ? selfJid.split('@')[0] : (sock.user?.id ? jidNormalizedUser(sock.user.id).split('@')[0] : null),
                    name: state.creds?.me?.name || sock.user?.name || null
                });
                if (selfJid) {
                    let ppUrl = null;
                    try {
                        ppUrl = await sock.profilePictureUrl(selfJid, 'image');
                    } catch {
                        try {
                            ppUrl = await sock.profilePictureUrl(selfJid, 'preview');
                        } catch {}
                    }
                    if (!ppUrl && state.creds?.me?.lid) {
                        try {
                            ppUrl = await sock.profilePictureUrl(jidNormalizedUser(state.creds.me.lid), 'preview');
                        } catch {}
                    }
                    if (ppUrl) {
                        if (currentSocket !== sock || shuttingDown) return;
                        sendToParent({ type: 'PP_URL', url: ppUrl });
                    }
                }
            } catch (e) {
                console.warn('[Worker] Profile picture fetch error:', e.message);
            }
        }
    });

    currentSocket = sock;
    // A stalled operation on a retired socket cannot hold a replacement's queue.
    const chatTails = new Map();
    let actionTail = Promise.resolve();
    let commandsPending = 0;
    sock.ev.on('messages.update', updates => {
        if (shuttingDown || sock !== currentSocket || !Array.isArray(updates)) return;
        activity.receiptsUpdated(updates);
        if (!notificationReceipts.size) return;
        const status = proto.WebMessageInfo.Status;
        for (const { key, update } of updates) {
            if (!key?.fromMe) continue;
            const pending = notificationReceipts.get(key.id);
            if (!pending) continue;
            if (pending.expires <= Date.now() || update?.status === status.ERROR) {
                notificationReceipts.delete(key.id);
            } else if ([status.DELIVERY_ACK, status.READ, status.PLAYED].includes(update?.status)) {
                notificationReceipts.delete(key.id);
                sendToParent({ type: 'NOTIFICATION_DELIVERED', notificationId: pending.id });
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type } = {}) => {
        if (shuttingDown || currentSocket !== sock || !Array.isArray(messages)) return;
        // The pre-dispatch passes run outside the per-message error handler.
        // Ignore incomplete entries without dropping other chats from the batch.
        messages = messages.filter(m => typeof m?.key?.remoteJid === 'string' && m.key.remoteJid);
        try {
        // A restored session can hold a stale Signal session for a contact
        // (their phone advanced the ratchet while the bot was down). Their
        // messages then fail decryption with Bad MAC forever: rc14's
        // auto-session-recreation only recreates when it thinks there is
        // NO session, so a corrupt-but-present session blocks the fix.
        // The CIPHERTEXT stub arrives BOTH as 'notify' (live) AND as
        // 'append' (offline batch right after reconnect — the most common
        // case), and libsignal converts per-session "Bad MAC" errors into
        // `SessionError("No matching sessions found for message")` before
        // the stub is built — so match that string too.
        const healCheck = (m) => {
            const stubParams = Array.isArray(m.messageStubParameters) ? m.messageStubParameters : [];
            return m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT
                && stubParams.some(p => /No matching sessions|Bad MAC/i.test(p));
        };
        for (const m of messages) {
            if (m.key?.remoteJid === 'status@broadcast' && !m.message) {
                console.warn('[Status] Undecoded delivery:', {
                    id: m.key.id, type, stubType: m.messageStubType,
                    reason: m.messageStubParameters
                });
            }
            if (!healCheck(m)) continue;
            const healJid = require('./lib/session-heal')(m.key);
            if (!healJid) continue;
            if (healedSessions.has(healJid)) continue;
            healedSessions.add(healJid);
            // Bounded like the other caches: long-running bots see many jids.
            if (healedSessions.size > 500) healedSessions.delete(healedSessions.values().next().value);
            try {
                const sessionId = sock.signalRepository.jidToSignalProtocolAddress(healJid);
                await state.keys.set({ session: { [sessionId]: null } });
                console.log(`[SessionHeal] Deleted stale Signal session for ${healJid} (Bad MAC).`);
                console.log(`[SessionHeal] Fresh key exchange forced with ${healJid}.`);
            } catch (e) { console.error('[SessionHeal] Failed:', e.message); }
        }
        // History sync normally gets dropped. Baileys delivers messages sent
        // from the linked phone as fresh `append` events, though, including
        // owner dot-commands. But `append` is the whole OFFLINE batch, not
        // just history sync — dropping all but fromMe commands blinded
        // anti-delete exactly when it matters most (a delete that happens
        // while we're down arrives here). Keep: fresh fromMe commands, recent
        // messages (statuses/replies/reactions still work after reconnect),
        // and revocation notices up to 6h old. Drop the rest of the history
        // flood and cap the batch so a huge backlog can't be re-processed.
        if (type === 'prepend' || type === 'replace') return;
        if (type === 'append') {
            const nowSec = Math.floor(Date.now() / 1000);
            const ageOf = (m) => {
                const ts = typeof m.messageTimestamp?.toNumber === 'function' ? m.messageTimestamp.toNumber() : Number(m.messageTimestamp || 0);
                return ts > 0 ? Math.abs(nowSec - ts) : Infinity;
            };
            const statusMsgs = messages.filter(m => m.key?.remoteJid === 'status@broadcast' && ageOf(m) <= 24 * 60 * 60);
            const recentCommands = [];
            const otherMsgs = messages.filter(m => {
                if (!m.key || m.key.remoteJid === 'status@broadcast') return false;
                const { text } = commandContent(unwrapContent(m.message));
                if (parseCommand(text, userSettings.commandPrefix)) {
                    if (m.key.fromMe === true && ageOf(m) <= 120) recentCommands.push(m);
                    return false;
                }
                // protocolMessage type 0 (REVOKE) = revocation notice — the anti-delete
                // payoff of an offline batch.
                if (m.message?.protocolMessage && (m.message.protocolMessage.type === 0 || m.message.protocolMessage.type === 'REVOKE')) return ageOf(m) <= 6 * 60 * 60;
                return ageOf(m) <= 15 * 60;
            }).slice(-100);
            // Preserve history order for quoted media and give fresh owner commands
            // their own budget so unrelated backfill cannot evict them.
            const keep = new Set([...statusMsgs, ...otherMsgs, ...recentCommands.slice(-100)]);
            messages = messages.filter(m => keep.has(m));
            if (messages.length === 0) return;
        }
        // Single 3s head start per batch — the first reply waits, the rest
        // of a burst don't stack extra delays
        let delayDone = false;
        const batchJobs = new Set();
        for (const m of messages) {
            // One bad message must not abort the whole batch (revokes, statuses
            // and replies in the rest of this batch are all dropped by a throw)
            try {
            if (shuttingDown || currentSocket !== sock) break;
            if (!m.key || !m.message) continue;
            const rawMessage = m.message;
            // Unwrap ephemeral/view-once/edited envelopes ONCE here (audit M11)
            // so every downstream text/caption read sees the real content.
            m.message = unwrapContent(m.message);
            const jid = m.key.remoteJid;
            if (!jid) continue;

            // Auto View-Once Reveal (antivv): automatically reveal incoming view-once media to owner
            if (userSettings.antivv && !m.key.fromMe && jid !== 'status@broadcast') {
                try {
                    // Detection must happen on the RAW message: the worker
                    // unwrapped the envelopes above, so the view-once wrapper
                    // is only visible in rawMessage. Cover every wrapper
                    // WhatsApp uses (incl. ephemeral wrapping a view-once) and
                    // the media-level `viewOnce` flag.
                    const VO_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
                    const findVo = (msg, depth = 0) => {
                        if (!msg || depth > 4) return null;
                        for (const w of VO_WRAPPERS) {
                            if (msg[w]?.message) return msg[w].message;
                        }
                        if (msg.ephemeralMessage?.message) return findVo(msg.ephemeralMessage.message, depth + 1);
                        if (msg.documentWithCaptionMessage?.message) return findVo(msg.documentWithCaptionMessage.message, depth + 1);
                        return null;
                    };
                    const vo = findVo(rawMessage);
                    const isViewOnceFlag = !!(m.message?.imageMessage?.viewOnce || m.message?.videoMessage?.viewOnce || m.message?.audioMessage?.viewOnce);
                    // Baileys rc14 sets key.isViewOnce on the decoded message
                    // (see decode-wa-message.js) — the most reliable signal.
                    const keySaysViewOnce = m.key?.isViewOnce === true;
                    if (vo || isViewOnceFlag || keySaysViewOnce) {
                        const innerVo = vo ? (unwrapContent(vo) || vo) : (m.message || {});
                        const mediaTypes = ['imageMessage', 'videoMessage', 'audioMessage'];
                        const vType = mediaTypes.find(t => innerVo[t]);
                        if (vType) {
                            const ownerJid = _ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
                            if (ownerJid) {
                                const Baileys = await loadBaileys();
                                const { downloadMediaToFile } = require('./lib/media');
                                let file;
                                try {
                                    // Same resilient path as `.vv`: supports
                                    // directPath-only media, re-requests the
                                    // media from the sender's device on 404/410,
                                    // and streams to disk (no giant Buffer).
                                    file = await downloadMediaToFile(sock, Baileys, {
                                        key: m.key,
                                        media: innerVo[vType],
                                        protoKey: vType,
                                        timeoutMs: 20000
                                    });
                                } catch (e) {
                                    console.error('[AntiVV] Failed to download view-once media:', e.message);
                                }
                                if (file) {
                                    const senderRaw = m.key.participant || jid || '';
                                    const senderPn = await resolveAuthorJid(sock, m.key).catch(()=>null);
                                    const senderNum = (senderPn || senderRaw || '').split('@')[0] || 'unknown';
                                    const chatLabel = jid.endsWith('@g.us') ? `Group ${jid.split('@')[0]}` : 'DM';
                                    const attr = `Auto View-Once from ${senderNum} (${chatLabel})`;
                                    const media = innerVo[vType];
                                    try {
                                        if (vType === 'imageMessage') await sock.sendMessage(ownerJid, { image: { url: file.path }, caption: media?.caption ? `${attr}\n\n${media.caption}` : attr });
                                        else if (vType === 'videoMessage') await sock.sendMessage(ownerJid, { video: { url: file.path }, caption: media?.caption ? `${attr}\n\n${media.caption}` : attr });
                                        else if (vType === 'audioMessage') {
                                            await sock.sendMessage(ownerJid, { audio: { url: file.path }, mimetype: media?.mimetype || 'audio/mpeg', ptt: !!media?.ptt });
                                            await sock.sendMessage(ownerJid, { text: attr });
                                        }
                                        console.log(`[AntiVV] Revealed view-once from ${senderNum} in ${jid} to owner ${ownerJid.split('@')[0]}`);
                                    } catch (err) {
                                        console.error(`[AntiVV] Send error to ${ownerJid}:`, err.message);
                                    } finally {
                                        if (file?.cleanup) file.cleanup();
                                    }
                                }
                            } else {
                                console.error('[AntiVV] No owner or admin JID available');
                            }
                        }
                    }
                } catch (e) { console.error('[AntiVV] auto-reveal error:', e.message, e.stack); }
            }
            
            // Skip newsletter/channel messages entirely
            const msgParticipant = m.key.participant;
            if (isJidNewsletter(jid) || (msgParticipant && isJidNewsletter(msgParticipant))) continue;

            // Track the most recent 1:1 chat as a target for typing/recording presence
            if (!jid.endsWith('@g.us') && jid !== 'status@broadcast' && !m.key.fromMe) {
                lastChatJid = jid;
                // Wait 3s before marking the chat active (typing/recording) so the
                // owner's phone has time to show the notification first. Single
                // pending poke — new messages just reschedule it.
                if (pokeTimer) clearTimeout(pokeTimer);
                pokeTimer = setTimeout(() => {
                    pokeTimer = null;
                    if (currentSocket) pokePresence(currentSocket);
                }, 3000);
                if (pokeTimer.unref) pokeTimer.unref();
            }

            // Anti-Delete: Save messages to the store. Statuses go in their
            // OWN store — they flood constantly (WhatsApp re-delivers unviewed
            // statuses with fresh ids) and would otherwise crowd out real chats.
            const isRevokeMsg = !!(m.message?.protocolMessage && (m.message.protocolMessage.type === 0 || m.message.protocolMessage.type === 'REVOKE'));
            const isReactionMsg = !!m.message?.reactionMessage;

            if (jid === 'status@broadcast') {
                if (!isRevokeMsg && !isReactionMsg) {
                    console.log(`[Status] Stanza received from ${(m.key.participant || 'unknown').split('@')[0]} (id: ${m.key.id}${m.key.fromMe ? ', own' : ''})`);
                    // ALWAYS store — .save needs this even when anti-delete-status
                    // is off (only the delete ALERT is gated, in the revoke handler).
                    _recoveryCache.putStatus(m.key.id, m.message, m.key, m.messageTimestamp);
                }
            } else if (!m.key.fromMe && !isRevokeMsg && !isReactionMsg) {
                // Store ALWAYS — .vv needs the original message when the
                // quoted stub ships without a usable media url. (Anti-delete
                // recovery reads the same cache; storing unconditionally is
                // harmless when the feature is off.)
                _recoveryCache.putMessage(m.key.id, m.message, m.key);
            }

            // 1. Anti-Delete (Detect Revoke)
            const msgType = Object.keys(m.message)[0];
            if (!msgType) continue;
            // Check the field directly: group messages can carry
            // senderKeyDistributionMessage before protocolMessage, in which
            // case first-key detection missed every revoke.
            if (isRevokeMsg) {
                const protoKey = m.message.protocolMessage.key || {};
                const targetId = protoKey.id;
                // Revokes for statuses come with the original status key, but fallback to checking status store
                let isStatus = protoKey.remoteJid === 'status@broadcast' || jid === 'status@broadcast';
                if (!isStatus && targetId && _statusStoreFacade.has(targetId)) {
                    isStatus = true;
                }
                const adEnabled = isStatus ? (userSettings.antideleteStatus !== false) : (userSettings.antideleteMsg !== false);
                if (adEnabled && targetId) {
                    // A single delete is re-delivered several times by WhatsApp —
                    // the deleted original also keeps re-delivering and re-fills the
                    // store, so WITHOUT this, one delete spams N alerts.
                    // (audit L16) The id is marked up front to suppress those
                    // re-deliveries, but the mark is ROLLED BACK when nothing was
                    // actually alerted (original not in the store yet) so a later
                    // re-delivery — after the original syncs — can still alert once.
                    if (!_revokedIds.has(targetId)) {
                        _revokedIds.add(targetId);
                        if (_revokedIds.size > 300) _revokedIds.delete(_revokedIds.values().next().value);
                        let oldMsg = isStatus ? _statusStoreFacade.get(targetId) : _msgStoreFacade.get(targetId);
                        if (!oldMsg && !isStatus && _statusStoreFacade.has(targetId)) {
                            isStatus = true;
                            oldMsg = _statusStoreFacade.get(targetId);
                        }
                        if (!oldMsg && isStatus && _msgStoreFacade.has(targetId)) {
                            isStatus = false;
                            oldMsg = _msgStoreFacade.get(targetId);
                        }

                        if (!(oldMsg && oldMsg.key && oldMsg.message)) {
                            console.log(`[Anti-Delete] Revocation received for uncached ${isStatus ? 'status' : 'message'} (id: ${targetId})`);
                            _revokedIds.delete(targetId);
                        } else {
                            // LID authors resolve to their real phone number via
                            // Baileys' LID mapping store (participantPn/senderPn
                            // are NOT populated on regular message keys)
                            const authorJid = await resolveAuthorJid(sock, oldMsg.key);
                            const displayJid = authorJid || oldMsg.key.participant || oldMsg.key.remoteJid || 'sender';
                            if (isStatus) {
                                // Same status is re-delivered with fresh ids then
                                // revoked repeatedly — dedup by author+content
                                const sig = (oldMsg.key.participant || '') + '|' + msgSignature(oldMsg);
                                const last = _alertedStatus.get(sig);
                                if (last && Date.now() - last < STATUS_ALERT_TTL) {
                                    console.log(`[Anti-Delete] Suppressed duplicate status alert (${displayJid.split('@')[0]})`);
                                    continue;
                                }
                                _alertedStatus.set(sig, Date.now());
                                if (_alertedStatus.size > 300) _alertedStatus.delete(_alertedStatus.keys().next().value);
                            }

                            // Route strictly to the bot owner's DM (never forwarded to another number).
                            // sock.user.id is the LID on these accounts — messages sent to the LID are silently
                            // dropped and never appear in the owner's DM.
                            const ownerJid = _ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
                            if (!ownerJid) continue;
                            
                            console.log(`[Anti-Delete] Detected deleted ${isStatus ? 'status' : 'message'} from ${displayJid} (routing to owner ${ownerJid.split('@')[0]})`);

                            // Recover content once
                            let recovered = null;
                            try {
                                recovered = await prepareRecoveredContent(sock, oldMsg, displayJid, isStatus);
                            } catch (e) {
                                console.error('[Anti-Delete] Content recovery preparation error:', e?.stack || e);
                            }

                            try {
                                const alert = { 
                                    text: `🛡️ *Anti-Delete Detected*\n\n*From:* @${displayJid.split('@')[0]}${isStatus ? '\n*Type:* Deleted status' : ''}\n*Message:*`,
                                    mentions: [displayJid]
                                };
                                await sock.sendMessage(ownerJid, alert, !isStatus && oldMsg ? { quoted: oldMsg } : undefined);
                            } catch (e) {
                                console.error(`[Anti-Delete] Alert error to ${ownerJid}:`, e?.message || e);
                            }
                            if (recovered?.msg) {
                                try {
                                    await sock.sendMessage(ownerJid, recovered.msg);
                                } catch (e) {
                                    console.error(`[Anti-Delete] Forward error to ${ownerJid}:`, e?.message || e);
                                }
                            } else if (recovered?.raw) {
                                try {
                                    await copyNForward(sock, ownerJid, recovered.raw);
                                } catch (e) {
                                    console.error(`[Anti-Delete] Raw forward error to ${ownerJid}:`, e?.message || e);
                                }
                            }
                            if (recovered?.cleanup) recovered.cleanup();
                        }
                    }
                }
                continue;
            }

            // 1b. Anti-Link (3 strikes: warn, then remove)
            // Anti-Link is a GROUP-ADMIN tool: it only runs when the account
            // has group-admin features enabled AND anti-link is switched on.
            if (jid.endsWith('@g.us') && userSettings.antilink && userSettings.groupAdmin && !m.key.fromMe) {
                const txt = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || m.message.videoMessage?.caption || m.message.documentMessage?.caption || '';
                const isLink = /(https?:\/\/|www\.|chat\.whatsapp\.com|t\.me|discord\.gg|youtube\.com|youtu\.be|instagram\.com|facebook\.com|tiktok\.com|bit\.ly|tinyurl|wa\.me|\b\w+\.(com|net|org|io|gh|info)\b)/i.test(txt);
                if (isLink) {
                    try {
                        const metaAL = await sock.groupMetadata(jid).catch(()=>null);
                        const senderAL = m.key.participant;
                        const senderOpJid = await resolveAuthorJid(sock, m.key) || senderAL;
                        const adminListAL = Array.isArray(userSettings.admins) ? userSettings.admins : [];
                        const listed = adminListAL.some(n => samePhone(n, senderOpJid));
                        const { member, admin } = groupRoster(metaAL, jidNormalizedUser);
                        const sender = member(senderAL, m.key.participantAlt);
                        const bot = member(sock.user?.id, sock.user?.lid, state.creds?.me?.id, state.creds?.me?.lid);
                        if (!listed && sender && !admin(sender) && admin(bot)) {
                            await sock.sendMessage(jid, {delete: m.key});
                            const wKey = `${jid}:${senderAL}`;
                            const now = Date.now();
                            const prior = antilinkWarns.get(wKey);
                            const row = prior?.expires > now ? prior : { count: 0, expires: now + 86400000 };
                            const wCount = ++row.count;
                            antilinkWarns.set(wKey, row);
                            if (antilinkWarns.size > 4096) antilinkWarns.delete(antilinkWarns.keys().next().value);
                            // Mention with the sender's REAL phone jid — a LID
                            // mention renders as raw digits, not the contact name
                            const mentionAL = senderOpJid;
                            if (wCount === 1) {
                                // Warn ONCE. Further links are deleted silently —
                                // repeat warnings just feed the troll.
                                await sock.sendMessage(jid, {text: `@${mentionAL.split('@')[0]} links not allowed`, mentions: [mentionAL]});
                                console.log(`[AntiLink] Warned ${mentionAL.split('@')[0]} in ${jid} (1st link)`);
                            } else if (wCount >= 3) {
                                const result = await sock.groupParticipantsUpdate(jid, [sender.id], 'remove');
                                if (!participantSucceeded(result)) continue;
                                console.log(`[AntiLink] Removed ${senderOpJid.split('@')[0]} in ${jid} (3rd link)`);
                                antilinkWarns.delete(wKey);
                            }
                            continue;
                        }
                    } catch(e){ console.error('[AntiLink] error', e.message) }
                }
            }

            // 2. Auto View Status — EVERY delivery is viewed, even duplicates
            //    (WhatsApp re-delivers unviewed statuses with fresh ids)
            //    Never skip the read when the author can't be resolved — skipping
            //    is what makes the status stay unviewed and re-deliver forever
            //    (an unbounded CPU loop on flood days).
            if (jid === 'status@broadcast' && require('./lib/status-post')(m.message) && userSettings.autostatus !== false) {
                await markStatusAsViewed(sock, m);
            }

            // Reactions require a read receipt. Respect the auto-view opt-out.
            if (jid === 'status@broadcast' && require('./lib/status-post')(m.message) && !m.key.fromMe && userSettings.autostatus !== false && userSettings.statusReact !== false) {
                const statusId = m.key.id;
                const selfJid = sock.authState?.creds?.me?.id ? jidNormalizedUser(sock.authState.creds.me.id) : (sock.user?.id ? jidNormalizedUser(sock.user.id) : null);
                const selfLid = sock.authState?.creds?.me?.lid ? jidNormalizedUser(sock.authState.creds.me.lid) : (sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null);
                const participant = m.key.participant || m.participant || (m.key.fromMe ? (selfLid || selfJid) : null);
                if (!m.key.participant && participant) m.key.participant = participant;
                const reactSig = (participant || '') + '|' + msgSignature(m);
                if (_reactedStatus.has(reactSig) && Date.now() - _reactedStatus.get(reactSig) < STATUS_REACT_TTL) continue;

                let emojis = [];
                if (Array.isArray(userSettings.reactEmojis)) {
                    emojis = userSettings.reactEmojis.filter(Boolean);
                } else if (typeof userSettings.reactEmojis === 'string') {
                    emojis = userSettings.reactEmojis.split(/[\s,]+/).filter(Boolean);
                }
                if (!emojis.length) emojis = DEFAULT_REACTIONS;
                const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];

                try { 
                    // WhatsApp requires the status to be registered as viewed first,
                    // otherwise the reaction is silently rejected.
                    const authorJid = await resolveAuthorJid(sock, m.key).catch(() => null) || (m.key.fromMe ? selfJid : null);
                    const participantsToAck = Array.from(new Set([authorJid, participant].filter(Boolean)));
                    for (const p of participantsToAck) {
                        try {
                            if (typeof sock.sendReceipt === 'function') {
                                await sock.sendReceipt('status@broadcast', p, [statusId], 'read');
                            }
                        } catch (e) {}
                    }

                    // Throttle bursts: only wait out the 800ms if the previous
                    // react in this batch already did (batch-wide, not per-status)
                    const elapsed = Date.now() - lastReactAt;
                    if (elapsed < 800) await new Promise(r => setTimeout(r, 800 - elapsed));
                    lastReactAt = Date.now();

                    if (participant) {
                        const reactionId = await require('./lib/status-reaction')(
                            sock, Baileys, { ...m.key, participant }, randomEmoji
                        );
                        _reactedStatus.set(reactSig, Date.now());
                        if (_reactedStatus.size > 300) _reactedStatus.delete(_reactedStatus.keys().next().value);
                        console.log(`[Status] Reaction accepted by WhatsApp: ${randomEmoji}, status=${statusId}, reaction=${reactionId}`);
                    }
                } catch (e) {
                    console.error('[Status] React Error:', e?.message || e);
                }
            }

            // 3b. Anti-Tag Status — detect statuses that tag groups.
            // Independent of groupAdmin: the dashboard presents it as its own
            // toggle, and the old groupAdmin !== false condition made it dead
            // unless Group Admin Tools was also switched on.
            if (jid === 'status@broadcast' && userSettings.antiTagStatus === true) {
                const ctxInfo = m.message.extendedTextMessage?.contextInfo || m.message.imageMessage?.contextInfo || m.message.videoMessage?.contextInfo || {};
                const mentionedJid = ctxInfo.mentionedJid || [];
                const groupMentions = ctxInfo.groupMentions || [];
                const text = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || m.message.videoMessage?.caption || '';
                const hasGroupTag = mentionedJid.some(j => String(j).endsWith('@g.us')) ||
                    groupMentions.some(g => String(g.groupJid || g.jid || '').endsWith('@g.us')) ||
                    /@\s*(all|everyone|group)/i.test(text);
                if (hasGroupTag) {
                    const senderJid = (await resolveAuthorJid(sock, m.key)) || m.key.participant || m.key.remoteJid;
                    // Status revokes target someone ELSE's status update — WhatsApp
                    // rejects those (we don't own the message), so the old delete
                    // call was a guaranteed failure. Log it; no fake action.
                    console.log(`[Anti-Tag] Status with group tag detected from ${senderJid?.split('@')[0] || 'unknown'} (statuses cannot be revoked by the bot)`);
                    try {
                        const senderNum = (senderJid || 'unknown').split('@')[0];
                        const alertText = `⚠️ *Anti-Tag Status Alert*\n\nGroup tag detected in status broadcast from @${senderNum}.${text ? `\n\nContent: "${text.slice(0, 120)}"` : ''}`;
                        const ownerJid = _ownerJid || (state.creds?.me?.id ? jidNormalizedUser(state.creds.me.id) : null);
                        if (ownerJid) {
                            await sock.sendMessage(ownerJid, { text: alertText, mentions: senderJid ? [senderJid] : [] }).catch(() => {});
                        }
                    } catch (e) {
                        console.error('[Anti-Tag] Alert error:', e.message);
                    }
                    continue;
                }
            }

            // 4. Skip Auto-Reply for all status broadcasts
            if (jid === 'status@broadcast') continue;

            // 4.5 Bot commands (prefix or ".") — owner (linked phone) or listed
            // admins. Ported from the GitHub version; runs after the group
            // admin block above so group tools keep priority in groups.
            {
                const { text: cmdText, context } = commandContent(m.message);
                const parsed = parseCommand(cmdText, userSettings.commandPrefix);
                if (parsed || hasCommandPrefix(cmdText, userSettings.commandPrefix)) {
                    const entry = resolveCommand(parsed, context, userSettings.commandPrefix);
                    if (!entry) continue;
                    if (!acceptCommand(m.key)) continue;
                    activity.received();
                    if (commandsPending >= 8 && batchJobs.size) await Promise.race(batchJobs);
                    if (commandsPending >= 8) {
                        activity.failed();
                        if (m.key.fromMe) await sock.sendMessage(jid, commandContentStyle({ text: 'Please try again shortly.' }, 'Queue busy', '⏳'), { quoted: m });
                        continue;
                    }
                    commandsPending++;
                    const independent = entry.independent;
                    const previous = chatTails.get(jid);
                    const ready = independent ? Promise.resolve(previous) : Promise.all([previous, actionTail]);
                    const job = ready.then(() => {
                        if (currentSocket !== sock || shuttingDown) return activity.failed();
                        return activity.run(sock, Baileys, (tracked, fail) =>
                            handleOwnerCommand(tracked, cmdText, m, jid, fail));
                    });
                    const tail = job.catch(err => console.error('[Command] Handler failed:', err.name)).finally(() => {
                        commandsPending--;
                        batchJobs.delete(tail);
                        if (chatTails.get(jid) === tail) chatTails.delete(jid);
                    });
                    chatTails.set(jid, tail);
                    batchJobs.add(tail);
                    if (!independent) {
                        actionTail = tail;
                        // Apply setting changes before interpreting later items in this batch.
                        await tail;
                    }
                    continue;
                }
            }

            // 5. Auto-Reply (master switch) — ChatAI toggle gates the AI replies below
            if (type === 'notify' && m.key.fromMe === false && userSettings.autoreply === true &&
                /@(s\.whatsapp\.net|lid|c\.us|g\.us)$/.test(jid) && getGroqStatus().configured) {
                const { text: msgText, context } = commandContent(m.message);
                const isGroup = jid.endsWith('@g.us');
                if (m.message.imageMessage && !ordinaryMedia(rawMessage, 'imageMessage')) continue;
                const audio = m.message.audioMessage;
                const voice = !msgText && !isGroup && userSettings.voiceNotes === true &&
                    audio?.ptt === true && ordinaryMedia(rawMessage, 'audioMessage') && (audio.url || audio.directPath);
                const image = !isGroup && userSettings.imageAI === true && ordinaryMedia(rawMessage, 'imageMessage');
                if (!msgText && !voice && !image) continue;

                const participant = isGroup ? (m.key.participant || m.participant || m.key.participantAlt) : undefined;
                if (isGroup && (!participant || !userSettings.groupChatAI)) continue;
                const prompt = isGroup ? groupPrompt(msgText, context, state.creds?.me, sock.user, jidNormalizedUser) : msgText;
                if (isGroup && hasCommandPrefix(prompt, userSettings.commandPrefix)) continue;
                if (!prompt && !voice && !image) continue;
                const aiCooldownKey = ai.historyKey(jid, participant);
                const intent = chatIntent(prompt);
                if (intent !== 'reply') {
                    const pendingReply = aiRepliesInFlight.get(aiCooldownKey);
                    if (intent === 'end' && acceptAI(m.key) && pendingReply) pendingReply.cancelled = true;
                    continue;
                }
                const request = { cancelled:false };
                const resolvedSender = await resolveAuthorJid(sock, participant ? { ...m.key, participant } : m.key);
                const eligible = () => !request.cancelled && currentSocket === sock && !shuttingDown &&
                    userSettings.autoreply === true && (!voice || userSettings.voiceNotes === true) &&
                    (!image || userSettings.imageAI === true) && (!isGroup || userSettings.groupChatAI === true) && canAutoReply(resolvedSender, userSettings);
                if (!eligible()) continue;
                if (!acceptAI(m.key)) continue;

                // Reserve the slot before downloading a voice note. Concurrent
                // upserts share the same per-sender and per-worker limits.
                const nowTs = Date.now();
                const lastTs = aiReplyCooldown.get(aiCooldownKey) || 0;
                if (aiRepliesInFlight.has(aiCooldownKey) ||
                    aiRepliesInFlight.size >= MAX_AI_IN_FLIGHT) continue;
                aiReplyCooldown.set(aiCooldownKey, nowTs);
                aiRepliesInFlight.set(aiCooldownKey, request);
                try {
                    let chatInput = prompt;
                    if (voice) {
                        if (!require('./lib/notification-presence')(userSettings.presence)) {
                            await sock.sendPresenceUpdate('recording', jid).catch(() => {});
                        }
                        const library = await loadBaileys();
                        if (!eligible()) continue;
                        chatInput = await transcribeNote(sock, library, m,
                            blob => eligible() ? transcribeVoice(blob) : '');
                        if (!chatInput || chatIntent(chatInput) !== 'reply' || !eligible()) continue;
                    }
                    const waitMs = Math.max(delayDone ? 0 : 3000, AI_REPLY_COOLDOWN_MS - (Date.now() - lastTs));
                    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
                    delayDone = true;
                    if (!eligible()) continue;
                    // Presence pokes are cosmetic — a failure here must not
                    // abort the whole AI reply
                    if (!require('./lib/notification-presence')(userSettings.presence)) {
                        try { await sock.sendPresenceUpdate('composing', jid); } catch (e) {}
                    }

                    if (!eligible()) continue;
                    const picture = image ? await imageData(sock, Baileys, m) : null;
                    if (!eligible()) continue;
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
                                const audio = await ai.speakReply(reply);
                                if (audio && userSettings.voiceReplies === true) {
                                    replyOpts = { audio, mimetype:'audio/ogg; codecs=opus', ptt:true };
                                }
                            } catch { console.warn('[AutoReply] Voice unavailable. Using text.'); }
                            if (!eligible()) continue;
                        }
                        if (isGroup) {
                            // @mention with the real number — a LID participant
                            // in the mention list silently fails to tag anyone
                            replyOpts.mentions = [resolvedSender || participant];
                        }
                        await sock.sendMessage(jid, replyOpts, { quoted: m });
                        aiReplyCooldown.set(aiCooldownKey, Date.now());
                        console.log('[AutoReply] Reply submitted');
                    }
                } catch (err) {
                    console.error('[AutoReply] Error:', err.message);
                } finally {
                    aiRepliesInFlight.delete(aiCooldownKey);
                    if (currentSocket === sock && !require('./lib/notification-presence')(userSettings.presence)) {
                        try { await sock.sendPresenceUpdate('paused', jid); } catch {}
                    }
                }
            }
            } catch (err) {
                console.error('[Msg] Error:', err.message);
            }
        }
        await Promise.all(batchJobs);
        } catch (err) {
            console.error('[Upsert] Unhandled error:', err.message);
        }
    });

    sock.ev.on('messaging-history.set', async ({ messages: histMsgs }) => {
        if (!Array.isArray(histMsgs) || userSettings.autostatus === false) return;
        for (const m of histMsgs) {
            if (currentSocket !== sock || userSettings.autostatus === false) break;
            if (m.key?.remoteJid === 'status@broadcast' && require('./lib/status-post')(m.message)) {
                try {
                    _recoveryCache.putStatus(m.key.id, m.message, m.key, m.messageTimestamp);
                    await markStatusAsViewed(sock, m);
                } catch (e) {}
            }
        }
    });

    sock.ev.on('call', async (calls) => {
        if (userSettings.anticall !== true) return;
        for (const call of calls) {
            if (call.status !== 'offer' || call.fromMe || call.offline) continue;
            try {
                const source = call.callerJid || call.from;
                const caller = call.callerPn || (source?.endsWith('@lid')
                    ? await resolveAuthorJid(sock, { remoteJid: source }) : source);
                if (currentSocket !== sock || shuttingDown || userSettings.anticall !== true) return;
                const adminList = Array.isArray(userSettings.admins) ? userSettings.admins : [];
                const isWhitelisted = adminList.some(n => samePhone(n, caller));
                if (isWhitelisted) {
                    console.log(`[AntiCall] Allowing call from whitelisted admin ${caller}`);
                    continue;
                }
                await sock.rejectCall(call.id, call.from);
                console.log(`[AntiCall] Rejected call from ${caller}${call.isGroup ? ' (group)' : ''}`);
            } catch (e) {
                console.error('[AntiCall] Reject error:', e.message);
            }
        }
    });
}

function launch() {
    start().catch(err => {
        if (shuttingDown) return;
        sendToParent({ type: 'CRASH', kind: 'startup', message: err.message });
        void stop(1);
    });
}

let stopping;
function stop(code = 0, discard = false) {
    if (!stopping) stopping = shutdown(discard).then(() => exit(code), () => exit(1));
    return stopping;
}

async function shutdown(discard) {
    shuttingDown = true;
    clearTimeout(startingTimer);
    clearTimeout(reconnectTimer);
    clearTimeout(replayTimer);
    clearInterval(cleanupTimer);
    clearInterval(cachePurgeTimer);
    clearPresence();
    activity.close();
    ai.close();
    for (const request of settingsRequests.values()) {
        clearTimeout(request.timer);
        request.resolve(false);
    }
    settingsRequests.clear();
    _recoveryCache.close({ discard });
    const sock = currentSocket;
    currentSocket = pairingReadySocket = null;
    try { sock?.ev?.removeAllListeners(); } catch {}
    try {
        if (sock?.end) await sock.end(undefined);
        else await sock?.ws?.close();
    } catch { /* The socket may have closed during shutdown. */ }
    connectAgent.destroy?.();
    await Promise.allSettled([pendingCredentialWrites, ...keyWrites]);
}

if (process.env.AV_NO_AUTOSTART !== '1') launch();
return { receive, stop };
}

module.exports = createAccount;
function runWorker(loadLibrary) {
    if (process.env.AV_MANAGED_WORKER !== '1' || !process.send) return bootWorker(loadLibrary);
    const timeout = setTimeout(() => process.exit(1), 10000);
    process.once('message', msg => {
        clearTimeout(timeout);
        if (msg?.type !== 'INIT' || !msg.settings || typeof msg.settings !== 'object') process.exit(1);
        bootWorker(loadLibrary, msg.settings);
    });
}

function bootWorker(loadLibrary, initialSettings) {
    require('./lib/session-log-guard')(globalThis.console);
    const send = (msg, cb) => {
        if (process.connected) process.send(msg, cb || (() => {}));
        else cb?.(new Error('Manager disconnected'));
    };
    const account = createAccount({
        userId: process.argv[2], phone: process.argv[3], loadLibrary, initialSettings,
        send, exit: code => process.exit(code)
    });
    process.on('message', account.receive);
    for (const event of ['SIGINT', 'SIGTERM', 'disconnect']) process.on(event, () => account.stop());

    let lastCpu = process.cpuUsage();
    let lastAt = process.hrtime.bigint();
    function publishMetrics() {
        const now = process.hrtime.bigint();
        const cpu = process.cpuUsage();
        const elapsed = Number(now - lastAt) / 1000;
        const used = cpu.user - lastCpu.user + cpu.system - lastCpu.system;
        lastAt = now;
        lastCpu = cpu;
        const mem = process.memoryUsage();
        send({ type: 'METRICS', rss: mem.rss / 1048576, heapUsed: mem.heapUsed / 1048576,
            cpuPercent: elapsed > 0 ? used * 100 / elapsed : 0 });
    }
    setInterval(publishMetrics, 30000).unref();
    publishMetrics();
}

module.exports.runWorker = runWorker;
if (require.main === module) runWorker();
