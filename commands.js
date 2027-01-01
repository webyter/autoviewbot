// commands.js — dot-command engine, originally ported from the GitHub
// version's bot_worker.js and extended since. Commands: .menu .ping .alive
// .settings .chatai .persona .allow .block .admin .autostatus .statusreact
// .antidelete .antideletestatus .antilink .groupadmin .save .vv .clear
// All group commands are dispatched through lib/group-commands.js.
//
// Adapter: the original closes over worker module state; here it's injected.
// GitHub settings keys are translated to the VPS schema via a Proxy
// (chatai→autoreply, antidelete→antideleteMsg).

const { phoneNumber, samePhone } = require('./lib/command-access');
const { parseCommand, commandContent, validPrefix, parseEmojis, isSingleEmoji } = require('./lib/command-parser');
const { isViewOnceTarget } = require('./lib/worker/anti-viewonce');


const isStatusPost = require('./lib/status-post');
const { resolveCommand, allowed, restricted, renderMenu, sectionIcon } = require('./lib/command-registry');
// Use the same application-level ping as Baileys' keepalive. A raw WebSocket
// ping can be swallowed by intermediaries and does not measure WhatsApp latency.
async function socketLatency(sock) {
    if (typeof sock?.query !== 'function') return null;
    const start = performance.now();
    let timer;
    try {
        const query = Promise.resolve().then(() => sock.query({
            tag: 'iq',
            attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
            content: [{ tag: 'ping', attrs: {} }]
        }, 2000));
        query.catch(() => {}); // prevent unhandledRejection if the 2s race timer wins
        // A stalled socket must not hold up the entire chat's command queue.
        const response = await Promise.race([query, new Promise(resolve => {
            timer = setTimeout(resolve, 2000);
        })]);
        return response?.attrs?.type === 'result' ? Math.round(performance.now() - start) : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
}

module.exports = function makeHandleOwnerCommand(deps) {
    const lastAnnouncement = new Map();
    const { sendToParent, loadBaileys, getCurrentSocket, getStatusStore, getMsgStore, getOwnerJid, clearHistory, clearAllHistory, historyKey, markStatusAsViewed } = deps;

    // Adapt the VPS worker's native status cache (id -> Baileys message) to
    // the GitHub command engine's shape (id -> { message, participant, ts }).
    // `ts` may already be provided by the worker (restored from the durable
    // cache) — otherwise it is derived from the Baileys timestamp.
    const wrapStatus = (m) => m ? {
        key: m.key,
        message: m.message,
        participant: m.key?.participant || m.participant || '',
        ts: (typeof m.ts === 'number' && m.ts > 0 ? m.ts :
            (typeof m.messageTimestamp?.toNumber === 'function' ? m.messageTimestamp.toNumber() : Number(m.messageTimestamp || 0)) * 1000
            || 0)
    } : null;
    const _statusStore = {
        get size() { return getStatusStore().size; },
        get(id) { return wrapStatus(getStatusStore().get(id)); },
        *values() { for (const m of getStatusStore().values()) yield wrapStatus(m); }
    };
    function activeStatus(status, now) {
        return status?.key?.remoteJid === 'status@broadcast' && status.key.id &&
            isStatusPost(status.message) && Number.isFinite(status.ts) && now - status.ts < 86400000;
    }
    async function viewActiveStatuses(sock) {
        let count = 0;
        if (!sock || !markStatusAsViewed) return count;
        const now = Date.now();
        for (const raw of getStatusStore().values()) {
            const current = getCurrentSocket();
            if (!current || (current !== sock && Object.getPrototypeOf(sock) !== current)) break;
            const status = wrapStatus(raw);
            if (!activeStatus(status, now) || status.key.fromMe) continue;
            try {
                if (await markStatusAsViewed(sock, raw)) count++;
            } catch (err) { console.error('[Cmd] Status receipt failed:', err.message); }
        }
        return count;
    }

    const KEYMAP = {
        chatai: 'autoreply',
        antidelete: 'antideleteMsg',
        persona: 'botInstructions',
        antitag: 'antiTagStatus',
        groupai: 'groupChatAI',
        groupchatai: 'groupChatAI',
        voicenotes: 'voiceNotes',
        vn: 'voiceNotes',
        prefix: 'commandPrefix',
        commandprefix: 'commandPrefix'
    };
    const userSettings = new Proxy(deps.userSettings, {
        get(t, k) { return (typeof k === 'string') ? t[KEYMAP[k] || k] : t[k]; },
        set(t, k, v) { t[KEYMAP[k] || k] = v; return true; }
    });

const numMatch = samePhone;

// Sender's bare number: group participant for groups, chat jid for DMs.
// LID-aware: on LID accounts the raw jid's digits are NOT the phone number,
// so allow/block/admin lists (which hold phone numbers) never match. Resolve
// via the alt fields WhatsApp ships alongside the key, then the LID mapping
// store. An unresolved LID never authorizes a sender.
async function senderNumber(m, jid) {
    const src = (jid.endsWith('@g.us') || jid === 'status@broadcast')
        ? (m.key?.participant || m.participant || '')
        : (m.key?.remoteJid || jid);
    if (!src) return '';
    try {
        const { isLidUser, isPnUser, jidNormalizedUser } = await loadBaileys();
        if (isLidUser(src)) {
            const alt = jid.endsWith('@g.us') ? m.key?.participantAlt : m.key?.remoteJidAlt;
            if (alt && isPnUser(alt)) return phoneNumber(jidNormalizedUser(alt));
            const sock = getCurrentSocket();
            const res = sock?.signalRepository?.lidMapping?.getPNForLID
                ? await sock.signalRepository.lidMapping.getPNForLID(src).catch(() => null)
                : null;
            if (res && isPnUser(res)) return phoneNumber(jidNormalizedUser(res));
            return '';
        }
        return isPnUser(src) ? phoneNumber(jidNormalizedUser(src)) : '';
    } catch {
        return phoneNumber(src);
    }
}

// Best-effort resolvable jid for @mentions. A mention renders as the
// person's NAME only when the jid in `mentions` maps to a contact on the
// receiving phone — a LID jid (or PN digits that don't match the mention)
// renders as raw numbers. Resolution order: already-PN → participantAlt →
// LID mapping store → group roster (entries carry both PN id and lid).
async function mentionJidFor(sock, chatJid, rawJid, m) {
    if (!rawJid) return '';
    let j = rawJid.includes('@') ? rawJid : rawJid + '@s.whatsapp.net';
    try {
        const { isLidUser, isPnUser, jidNormalizedUser } = await loadBaileys();
        if (isPnUser(j)) return jidNormalizedUser(j);
        if (!isLidUser(j)) return j;
        const alt = commandContent(m?.message).context.participantAlt;
        if (alt && isPnUser(alt)) return jidNormalizedUser(alt);
        if (sock?.signalRepository?.lidMapping?.getPNForLID) {
            const res = await sock.signalRepository.lidMapping.getPNForLID(j).catch(() => null);
            if (res && isPnUser(res)) return jidNormalizedUser(res);
        }
        if (chatJid.endsWith('@g.us')) {
            const meta = await sock.groupMetadata(chatJid).catch(() => null);
            const norm = jidNormalizedUser(j);
            const pt = (meta?.participants || []).find(p =>
                (p.lid && jidNormalizedUser(p.lid) === norm) || jidNormalizedUser(p.id) === norm);
            if (pt?.phoneNumber && isPnUser(pt.phoneNumber)) return jidNormalizedUser(pt.phoneNumber);
            if (pt && isPnUser(pt.id)) return jidNormalizedUser(pt.id);
        }
    } catch { /* fall through */ }
    return j;
}

// Shared forward helper (lib/forward.js) — Baileys rc14 reads `forward`
// and `force`; `forwardContent` was never a real field.
const copyNForward = deps.copyNForward;

// NOTE: groqKey is intentionally NOT here. The Groq key is supplied by the
// operator (env / .env), never per user.
const { DIV, fb, commandContentStyle } = require('./lib/command-style');

const EIGHT_BALL = [
    'It is certain.', 'Without a doubt.', 'You may rely on it.',
    'Yes, definitely.', 'Signs point to yes.', 'Outlook good.',
    'Most likely.', 'Ask again later.', 'Better not tell you now.',
    'Cannot predict now.', "Don't count on it.", 'My reply is no.',
    'My sources say no.', 'Very doubtful.', 'Concentrate and ask again.',
];
const JOKES = [
    'Why do programmers prefer dark mode? Because light attracts bugs.',
    'Debugging: being the detective in a crime movie where you are also the murderer.',
    'There are 10 types of people: those who understand binary and those who do not.',
    'My code works on my phone. I refuse to test it anywhere else.',
    'Trotro mate logic: the car is full until he sees one more passenger.',
    'Why did the developer go broke? He used up all his cache.',
    "Your Wi-Fi relationship status: it's complicated.",
    'I fixed the bug by adding a comment that says DO NOT TOUCH.',
    'Bank app: your session has expired. You logged in three seconds ago.',
    'Ghana forecast today: sunny, cloudy and raining — all before noon.',
    'My phone battery lasts longer than my motivation on Mondays.',
    'I put my phone in airplane mode but it refused to fly.',
    'ACCRA traffic is the only place where moving two metres counts as progress.',
    'I asked the barber to make me look sharp. Now I am afraid of scissors.',
    'My wallet is like an onion — every time I open it, I cry.',
    'ECG took the light, so I charged my phone with hope. It is at 4%.',
    'I am on a seafood diet. I see food and I eat it.',
    'The only exercise I did this month was running out of data.',
    "Never trust an atom. They make up everything.",
    'I would tell you a UDP joke, but you might not get it.',
    'DSTV: 500 channels and nothing is on. Story of my life.',
    'My bed and I are in a serious relationship. Mornings tear us apart.',
];
const QUOTES = [
    'Fall seven times, stand up eight.',
    'Slow progress is still progress.',
    'Discipline is choosing between what you want now and what you want most.',
    'Nobody is coming to save you. Good — you get to.',
    'The best time to plant a tree was 20 years ago. The second best time is now.',
    'Do something today that your future self will thank you for.',
    'Small daily wins compound.',
    'You do not have to be great to start, but you have to start to be great.',
    'A river cuts through rock not because of its power, but its persistence.',
    'Compare yourself to who you were yesterday, not to who someone else is today.',
    'Hard seasons grow deep roots.',
    'If you are tired of starting over, stop giving up.',
    'Opportunities do not knock twice — but they do text. Reply.',
    'Fear is a liar. The data says you have survived 100% of your worst days.',
    'Make peace with your past so it does not spoil your present.',
    'The person who moves a mountain begins by carrying away small stones.',
    'You cannot go back and change the start, but you can start where you are and change the ending.',
    'Stars cannot shine without darkness.',
];
const fmtMs = (ms) => ms == null ? '`—`' : '`' + ms + ' ms`';
const onOff = (v) => v ? 'ON ✅' : 'OFF ❌';

async function handleOwnerCommand(sock, body, m, jid, fail = () => {}) {
    if (!m?.key || !jid) return false;
    const prefix = userSettings.commandPrefix || '.';
    const { context } = commandContent(m.message);
    const isOwner = m.key.fromMe === true;

    // A stanza ID alone does not identify a chat. Never reuse another
    // conversation's cached payload when resolving a quoted command.
    function cachedQuote(id) {
        if (!id || typeof getMsgStore !== 'function') return null;
        const original = getMsgStore().get(id);
        if (!original?.message || original.key?.id !== id) return null;
        const source = original.key.remoteJid;
        if (source !== jid && (!m.key.remoteJidAlt || source !== m.key.remoteJidAlt || jid.endsWith('@g.us'))) return null;
        return original;
    }

    let parsed = parseCommand(body, userSettings.commandPrefix);
    if (!parsed && isOwner && isSingleEmoji(body) && (context.stanzaId || context.quotedMessage)) {
        const cached = context.stanzaId ? cachedQuote(context.stanzaId) : null;
        if (isViewOnceTarget(context.quotedMessage, cached)) {
            parsed = { cmd: 'vv2', parts: [], bodyClean: 'vv2', prefix };
        }
    }
    if (!parsed) return false;
    const { cmd, parts, bodyClean } = parsed;
    const entry = resolveCommand(parsed, context, prefix);
    if (!entry) return false;
    if (!isOwner && (userSettings.mode === 'self' || entry?.access === 'owner')) return false;

    const { jidNormalizedUser } = await loadBaileys();
    const adminList = Array.isArray(userSettings.admins) ? userSettings.admins : [];
    const senderNum = !isOwner && adminList.length ? await senderNumber(m, jid) : '';
    const listedAdmin = !isOwner && adminList.some(n => numMatch(senderNum, n));
    const actor = { isOwner, listedAdmin, mode: userSettings.mode, blockedFeatures: userSettings.blockedFeatures };
    if (!allowed(entry, actor)) return false;

    function send(to, content, options) {
        const styled = commandContentStyle(content, entry.name, sectionIcon(entry.section));
        return sock.sendMessage(to, styled, options);
    }
    async function reply(text) {
        let to = jid;
        if (entry?.privateReply) {
            // Avoid publishing phone lists, instructions or account settings
            // in the group or to the other person in an owner's DM.
            if (isOwner) to = getOwnerJid?.() || sock.user?.id;
            else if (jid.endsWith('@g.us')) to = (senderNum ? senderNum + '@s.whatsapp.net' : null) || m.key.participantAlt || m.key.participant || m.participant;
            if (!to) return;
            to = jidNormalizedUser(to);
        }
        // Linked devices can report a self-chat under the owner's LID.
        // Match only the authenticated account, never another outgoing DM.
        const ownLid = sock.user?.lid || sock.authState?.creds?.me?.lid;
        if (isOwner && to === jid && jid.endsWith('@lid') && ownLid &&
            jidNormalizedUser(ownLid) === jidNormalizedUser(jid)) {
            const phone = getOwnerJid?.() || sock.user?.id;
            if (phone?.endsWith('@s.whatsapp.net')) to = jidNormalizedUser(phone);
        }
        await send(to, { text }, to === jid ? { quoted: m } : undefined);
    }
    const restrictionMessage = 'This feature is restricted by your administrator.';
    if (restricted(entry, actor)) {
        if (!isOwner && !listedAdmin) return false;
        fail();
        await reply(restrictionMessage);
        return true;
    }
    if (entry.group) {
        return entry.run({ fail, send, lastAnnouncement, sock, jid, m, cmd, parts, prefix, enabled: userSettings.groupAdmin === true, normalize: jidNormalizedUser, reply });
    }
    const apply = async (changes, okMsg) => {
        if (userSettings.blockedFeatures?.length) {
            const proposed = { blockedFeatures: userSettings.blockedFeatures };
            for (const [key,value] of Object.entries(changes)) proposed[KEYMAP[key] || key] = value;
            if (require('./lib/account-policy').violatesPolicy(proposed)) {
                fail();
                await reply(restrictionMessage);
                return false;
            }
        }
        if (typeof deps.persistSettings === 'function') {
            let saved = false;
            try { saved = await deps.persistSettings(changes); }
            catch (err) { console.error('[Cmd] Settings write failed:', err.message); }
            if (!saved) { fail(); await reply('Could not save settings. Please try again.'); return false; }
        } else {
            sendToParent({ type: 'UPDATE_SETTINGS', changes });
        }
        const prevPersona = deps.userSettings.botInstructions || deps.userSettings.persona;
        const wasChatOn = deps.userSettings.autoreply;
        for (const [k, v] of Object.entries(changes)) {
            userSettings[k] = v;
            if (k === 'persona' || k === 'botInstructions') deps.userSettings.persona = v;
        }
        if (prevPersona !== (deps.userSettings.botInstructions || deps.userSettings.persona) ||
            (wasChatOn && !deps.userSettings.autoreply)) {
            clearAllHistory?.();
        }
        await reply(okMsg);
        return true;
    };
    await entry.run({
        fail, send, sock, m, jid, cmd, parts, bodyClean, prefix, context, isOwner, listedAdmin,
        jidNormalizedUser, reply, apply, userSettings, getOwnerJid, loadBaileys,
        clearHistory, historyKey, markStatusAsViewed, getCurrentSocket, cachedQuote,
        _statusStore, activeStatus, viewActiveStatuses, socketLatency, copyNForward,
        mentionJidFor, phoneNumber, numMatch, validPrefix, parseEmojis, fb, DIV,
        fmtMs, onOff, EIGHT_BALL, JOKES, QUOTES,
        menu: () => renderMenu(actor, prefix, cmd === 'help', parts.join(' '))
    });
    return true;
}
    return handleOwnerCommand;
};
