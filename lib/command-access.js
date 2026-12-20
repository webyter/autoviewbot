'use strict';

// Exact phone identity; Ghana national numbers retain backward compatibility.
// Never treat an unresolved LID as a phone number or authorize by suffix.
function phoneNumber(value) {
    if (typeof value !== 'string') return '';
    let raw = value.trim();
    if (raw.includes('@')) {
        const match = /^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(raw);
        if (!match) return '';
        raw = match[1];
    }
    if (!/^\+?[\d\s()-]+$/.test(raw)) return '';
    let digits = raw.replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (/^0\d{9}$/.test(digits)) digits = '233' + digits.slice(1);
    return /^[1-9]\d{6,14}$/.test(digits) ? digits : '';
}
function samePhone(a, b) {
    const x = phoneNumber(a), y = phoneNumber(b);
    return !!x && x === y;
}
// Baileys may identify a participant by a phone JID, a LID or both.
function groupRoster(meta, normalize) {
    const rows = Array.isArray(meta?.participants) ? meta.participants.filter(row => row?.id) : [];
    const norm = id => typeof id === 'string' && id ? normalize(id) : '';
    const byId = new Map();
    for (const row of rows) {
        for (const id of [row.id, row.phoneNumber, row.lid].map(norm)) {
            if (id) byId.set(id, row);
        }
    }
    const member = (...ids) => ids.map(id => byId.get(norm(id))).find(Boolean);
    const admin = row => !!row && (row.admin === 'admin' || row.admin === 'superadmin' ||
        row.isSuperAdmin === true || row.isAdmin === true);
    return { rows, member, admin };
}
function participantSucceeded(result, expected = 1) {
    return Array.isArray(result) && result.length === expected &&
        result.every(row => String(row?.status) === '200');
}
function canAutoReply(sender, settings) {
    const allow = Array.isArray(settings.allow) ? settings.allow : [];
    const block = Array.isArray(settings.block) ? settings.block : [];
    if (!allow.length && !block.length) return true;
    const number = phoneNumber(sender);
    if (!number || block.some(n => samePhone(n, number))) return false;
    return !allow.length || allow.some(n => samePhone(n, number));
}
module.exports = { phoneNumber, samePhone, groupRoster, participantSucceeded, canAutoReply };

const MODES = Object.freeze({
    self: 'Only you can run commands.',
    private: 'You and listed admins can run commands.',
    public: 'Everyone can use public commands. Admin and owner permissions still apply.'
});
function accessMode(row) {
    if (row?.mode === 'public' || row?.mode === 'private') return row.mode;
    // Older self mode included listed admins. Retain their access until the
    // account explicitly selects an access level under the three-mode scheme.
    if (!row?.modeVersion && (!row?.mode || row.mode === 'self') && Array.isArray(row?.admins) && row.admins.length) return 'private';
    return 'self';
}
module.exports.MODES = MODES;
module.exports.accessMode = accessMode;
