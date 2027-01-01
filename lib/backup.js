'use strict';

// lib/backup.js — safe non-secret settings export and import.
//
// An export/import must never touch secrets or account/billing fields:
// password hash, session secret, Groq key, role, suspension, rental dates,
// blockedFeatures, and createdAt are always excluded.

const { validPrefix } = require('./command-parser');
const { isValidGroupOverrides, sanitizeGroupOverrides } = require('./worker-settings');
const SECRET_FIELDS = new Set([
    'password', 'groqKey', 'sessionSecret'
]);

const IMPORT_VERSION = 1;
const BOOLEAN_SETTINGS = new Set([
    'autoreply', 'autostatus', 'statusReact', 'antideleteMsg', 'antideleteStatus', 'antiedit',
    'antiTagStatus', 'antivv', 'antivvDm', 'antivvGroups', 'anticall', 'antilink', 'groupAdmin', 'groupChatAI', 'voiceNotes', 'imageAI', 'voiceReplies'
]);
const LIST_SETTINGS = new Set(['allow', 'block', 'admins']);
const EXPORT_KEYS = [
    ...BOOLEAN_SETTINGS,
    ...LIST_SETTINGS,
    'botName', 'botInstructions', 'commandPrefix', 'presence', 'mode', 'reactEmojis', 'browserMode', 'antivvGroupOverrides'
];
const ALIASES = { chatai: 'autoreply', antidelete: 'antideleteMsg', persona: 'botInstructions', prefix: 'commandPrefix', groupai: 'groupChatAI' };

function validateSetting(key, value) {
    if (BOOLEAN_SETTINGS.has(key)) return typeof value === 'boolean';
    if (LIST_SETTINGS.has(key)) return Array.isArray(value) && value.length <= 200 &&
        value.every(item => typeof item === 'string' && /^\+?\d{1,32}$/.test(item));
    if (key === 'antivvGroupOverrides') return isValidGroupOverrides(value);
    if (key === 'botName') return typeof value === 'string' && value.length <= 64;
    if (key === 'botInstructions') return typeof value === 'string' && value.length <= 1000;
    if (key === 'commandPrefix') return validPrefix(value);
    if (key === 'presence') return ['auto', 'none', 'off', 'online', 'available', 'typing', 'recording'].includes(value);
    if (key === 'mode') return ['public', 'private', 'self'].includes(value);
    if (key === 'browserMode') return ['android', 'web'].includes(value);
    if (key === 'reactEmojis') return typeof value === 'string' ? value.length <= 256 :
        Array.isArray(value) && value.length <= 64 && value.every(item => typeof item === 'string' && item.length <= 32);
    return null; // Account, billing, lifecycle and secret fields are never imported/exported.
}

function exportUser(db, username) {
    const row = db?.[username];
    if (!row || typeof row !== 'object') throw new Error('Unknown user');
    const settings = {};
    for (const key of EXPORT_KEYS) {
        if (row[key] !== undefined && validateSetting(key, row[key]) === true) {
            settings[key] = key === 'antivvGroupOverrides'
                ? sanitizeGroupOverrides(row[key])
                : (Array.isArray(row[key]) ? [...row[key]] : row[key]);
        }
    }
    return {
        version: IMPORT_VERSION,
        exportedAt: new Date().toISOString(),
        username,
        settings
    };
}

// Import one user's settings onto an existing user (keys present in the
// payload overwrite; the rest are left alone). Never touches secrets.
function importUser(db, username, payload) {
    const row = db?.[username];
    if (!row) throw new Error('Unknown user');
    const incoming = payload?.settings || payload;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('Nothing to import');
    let applied = 0;
    const changes = {};
    for (const [inputKey, value] of Object.entries(incoming)) {
        const key = Object.prototype.hasOwnProperty.call(ALIASES, inputKey) ? ALIASES[inputKey] : inputKey;
        const valid = validateSetting(key, value);
        if (valid === null) continue;
        if (!valid) throw new Error(`Invalid setting: ${inputKey}`);
        changes[key] = key === 'antivvGroupOverrides'
            ? sanitizeGroupOverrides(value)
            : (Array.isArray(value) ? [...value] : value);
        applied++;
    }
    Object.assign(row, changes);
    if ('mode' in changes) row.modeVersion = 2;
    if ('botInstructions' in changes && 'persona' in row) row.persona = row.botInstructions;
    return { applied, username };
}

module.exports = { SECRET_FIELDS, IMPORT_VERSION, exportUser, importUser };
