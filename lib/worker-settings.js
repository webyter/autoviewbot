'use strict';

// Only these fields may cross from the account store to a worker.
const WORKER_SETTINGS_KEYS = ['blockedFeatures', 'autoreply', 'autostatus', 'statusReact', 'reactEmojis', 'antideleteMsg', 'antideleteStatus', 'antiTagStatus', 'presence', 'mode', 'anticall', 'botName', 'botInstructions', 'antilink', 'groupAdmin', 'groupChatAI', 'antivv', 'allow', 'block', 'persona', 'admins', 'commandPrefix', 'voiceNotes', 'imageAI', 'voiceReplies', 'browserMode'];
const DEFAULT_REACTIONS = Object.freeze(['❤️', '🖤', '💚', '🤍', '💙', '🩷', '🩵']);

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

module.exports = { WORKER_SETTINGS_KEYS: Object.freeze(WORKER_SETTINGS_KEYS), DEFAULT_REACTIONS, workerSettingsPayload };
