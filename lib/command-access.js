'use strict';

// Exact phone identity; Ghana national numbers retain backward compatibility.
// Never treat an unresolved LID as a phone number or authorize by suffix.
function phoneNumber(value) {
    if (typeof value !== 'string') return '';
    let raw = value.trim();
    if (raw.includes('@')) {
        if (!/@(?:s\.whatsapp\.net|c\.us)$/.test(raw)) return '';
        raw = raw.split('@')[0].split(':')[0];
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
function participantSucceeded(result, expected = 1) {
    return Array.isArray(result) && result.length === expected &&
        result.every(row => String(row?.status) === '200');
}
module.exports = { phoneNumber, samePhone, participantSucceeded };
