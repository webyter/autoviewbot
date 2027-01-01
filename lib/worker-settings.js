'use strict';

// Only these fields may cross from the account store to a worker.
const WORKER_SETTINGS_KEYS = ['blockedFeatures', 'autoreply', 'autostatus', 'statusReact', 'reactEmojis', 'antideleteMsg', 'antideleteStatus', 'antiedit', 'antiTagStatus', 'presence', 'mode', 'anticall', 'botName', 'botInstructions', 'antilink', 'groupAdmin', 'groupChatAI', 'antivv', 'antivvDm', 'antivvGroups', 'antivvGroupOverrides', 'allow', 'block', 'persona', 'admins', 'commandPrefix', 'voiceNotes', 'imageAI', 'voiceReplies', 'browserMode'];
const DEFAULT_REACTIONS = Object.freeze(['❤️', '🖤', '💚', '🤍', '💙', '🩷', '🩵']);
const GROUP_JID_RE = /^\d{5,25}(?:-\d{1,15})?@g\.us$/;

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidGroupOverrides(value) {
    if (!isPlainObject(value)) return false;
    const entries = Object.entries(value);
    if (entries.length > 200) return false;
    return entries.every(([k, v]) => GROUP_JID_RE.test(k) && typeof v === 'boolean');
}

function sanitizeGroupOverrides(value) {
    if (!isPlainObject(value)) return {};
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (GROUP_JID_RE.test(k) && typeof v === 'boolean') {
            out[k] = v;
            if (Object.keys(out).length >= 200) break;
        }
    }
    return out;
}

function workerSettingsPayload(row) {
    if (!row) return {};
    const out = {};
    for (const key of WORKER_SETTINGS_KEYS) {
        if (row[key] !== undefined) out[key] = row[key];
    }
    out.antideleteMsg ??= row.antidelete ?? true;
    out.antideleteStatus ??= row.antidelete ?? true;
    out.botInstructions = out.botInstructions || out.persona || '';
    out.persona = out.botInstructions;
    out.reactEmojis ??= DEFAULT_REACTIONS.join(',');
    return out;
}

module.exports = {
    WORKER_SETTINGS_KEYS: Object.freeze(WORKER_SETTINGS_KEYS),
    DEFAULT_REACTIONS,
    GROUP_JID_RE,
    isValidGroupOverrides,
    sanitizeGroupOverrides,
    workerSettingsPayload
};
