'use strict';

function hasProductName(text) {
    return String(text).normalize('NFKC').replace(/[\s\p{P}\p{Cf}]/gu, '').toLowerCase().includes('autoviewer');
}

function ownerName(...candidates) {
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const name = candidate.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, 64);
        if (!name || hasProductName(name) || /^(?:WhatsApp User|Owner|undefined|null)$/i.test(name) || /@(s\.whatsapp\.net|lid|c\.us|g\.us)/i.test(name)) continue;
        if (!/\p{L}/u.test(name) || /(?:\d[ ().+-]*){7}/.test(name)) continue;
        return name;
    }
    return '';
}

// Prefer an explicit name field over introductions in natural-language presets.
function personaName(prompt) {
    if (typeof prompt !== 'string') return '';
    const patterns = [
        /(?:^|[\n;.!?]\s*|\s)(?:(?:my|your|owner(?:'s)?|bot|display)\s+)?name\s*[:=]\s*/iu,
        /\b(?:(?:my|your|the owner's) name is|call yourself|call me|you go by|i go by)\s+/iu,
        /(?:^|[\n;.!?]\s*)(?:you are|you're|i am|i['’]m)\s+/iu
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(prompt);
        if (!match) continue;
        const rest = prompt.slice(match.index + match[0].length).trim();
        const raw = rest.split(/[\n,;.!?()|]|\s+(?:and|but|who|from|with|when|you|always|reply|speak|use|based|aged|is|as)\b/iu)[0]
            .replace(/^["'“‘`*]+|["'”’`*]+$/gu, '').trim();
        if (!raw || raw.length > 64 || raw.split(/\s+/).length > 5) continue;
        if (/^(?:a|an|the|my|your|not|very|always|friendly|kind|helpful|funny|polite|professional|casual|happy|smart|here|going|called to|chatting)\b/i.test(raw)) continue;
        if (pattern === patterns[2] && !/^\p{Lu}/u.test(raw)) continue;
        const name = ownerName(raw);
        if (name) return name;
    }
    return '';
}

function asksName(input) {
    const text = input.toLowerCase().replace(/[’‘]/g, "'").replace(/[?!.,:;]+/g, ' ')
        .replace(/\s+/g,' ').trim().replace(/^(?:hey|hi|hello|please) /, '').replace(/ please$/, '');
    return /^(?:what(?:'s|s| is) (?:your|ur) (?:full |real )?name|(?:your|ur) name|who (?:are|r) (?:you|u)|what (?:should|can) i call you|(?:can you )?tell me (?:your|ur) name|(?:what|wetin) (?:be|is) (?:your|ur) name|who (?:you|u) be|how (?:do )?they call you)$/.test(text);
}

// Return null for unrelated conversations. A direct mention must match the
// linked account's PN or LID, never just the digits of a different address.
function groupPrompt(text, context, me, user, normalize) {
    const ids = new Set([me?.id, me?.lid, user?.id, user?.lid]
        .filter(id => typeof id === 'string' && id).map(normalize).filter(Boolean));
    const mentions = Array.isArray(context?.mentionedJid) ? context.mentionedJid : [];
    let matched = mentions.some(id => typeof id === 'string' && ids.has(normalize(id)));
    for (const id of ids) {
        const digits = id.split('@')[0];
        if (!/^\d+$/.test(digits)) continue;
        const tag = new RegExp('(^|\\s)@' + digits + '(?!\\d)', 'g');
        if (tag.test(text)) {
            if (!mentions.length) matched = true;
            text = text.replace(tag, '$1');
        }
    }
    return matched ? text.replace(/^[\s,:-]+/, '').trim() : null;
}

// Match the entire message so a longer request starting with “OK” still works.
function chatIntent(text) {
    const words = String(text || '').normalize('NFKC').toLowerCase()
        .replace(/[\p{Cf}\uFE0E\uFE0F]/gu, '')
        .match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!words || words.length !== 1) return 'reply';
    const word = words[0];
    if (word === 'hi') return 'reply';
    if (/^(?:ok+|okay+|k+)$/.test(word)) return 'end';
    return /^(?:\p{L}\p{M}*){1,2}$/u.test(word) ? 'skip' : 'reply';
}

module.exports = { chatIntent, ownerName, personaName, hasProductName, asksName, groupPrompt };
