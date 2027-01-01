'use strict';

const FEATURES = Object.freeze(['autoreply','voiceNotes','voiceReplies','imageAI','groupChatAI',
    'antideleteMsg','antideleteStatus','antiedit','autostatus','statusReact','anticall','antilink','groupAdmin',
    'antiTagStatus','antivv','publicCommands']);

function violatesPolicy(row) {
    if (row?.isAdmin) return false;
    return row?.blockedFeatures?.some(key => key === 'publicCommands' ? row.mode === 'public' : row[key] === true);
}

// Blocking turns a feature off. Restoring permission never opts the member back in.
function restrict(row) {
    for (const key of row.blockedFeatures || []) {
        if (key === 'publicCommands') {
            if (row.mode === 'public') {
                row.mode = 'self';
                row.modeVersion = 2;
            }
        } else if (FEATURES.includes(key)) row[key] = false;
    }
    if (!row.groupAdmin) row.antilink = false;
}

// Pairing by phone writes me.id before the device has actually been linked.
// QR links may have a signed account identity without registered being true.
function byteLength(value) {
    if (value instanceof Uint8Array) return value.byteLength;
    if (value?.type !== 'Buffer' || typeof value.data !== 'string') return 0;
    const bytes = Buffer.from(value.data, 'base64');
    return bytes.toString('base64') === value.data ? bytes.length : 0;
}

function linkedCredentials(creds) {
    return /^\d+(?::\d+)?@s\.whatsapp\.net$/.test(creds?.me?.id || '') &&
        byteLength(creds.account?.details) > 0 && byteLength(creds.account?.accountSignature) === 64 &&
        byteLength(creds.noiseKey?.private) === 32 && byteLength(creds.signedIdentityKey?.private) === 32;
}

function expiryReminder(row, now = Date.now()) {
    if (!row?.rentalExpiresAt || row.isAdmin || row.suspended) return null;
    const days = Math.ceil((row.rentalExpiresAt - now) / 86400000);
    if (days > 7 || days <= 0) return null;
    const stage = days <= 1 ? 1 : days <= 3 ? 3 : 7;
    return {
        id: 'renew-' + row.createdAt + '-' + row.rentalExpiresAt + '-' + stage,
        title: days === 1 ? 'Access ends within 24 hours' : 'Subscription renewal reminder',
        message: 'Your bot will stop in ' + (days === 1 ? 'less than a day' : 'up to ' + days + ' days') +
            '. Contact the administrator to renew access.',
        type: 'warning', created_at: new Date(row.rentalExpiresAt - stage * 86400000).toISOString()
    };
}

module.exports = { FEATURES, violatesPolicy, restrict, linkedCredentials, expiryReminder };
