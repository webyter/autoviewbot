'use strict';

// Local display lifetime, not a guarantee of WhatsApp's code lifetime.
const PAIRING_TTL_MS = 120000;
function normalizePhone(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || !/^\+?[\d\s()-]+$/.test(value.trim())) throw new Error('Enter a valid phone number with country code.');
    const phone = value.replace(/\D/g, '');
    if (!/^[1-9]\d{6,14}$/.test(phone)) throw new Error('Enter a valid phone number with country code.');
    return phone;
}
function freshPairing(inst, cached, now = Date.now()) {
    if (!inst || !cached || inst.status === 'online' || inst.status === 'error' ||
        inst.status === 'offline' || !inst.phoneNumber || cached.phone !== inst.phoneNumber ||
        cached.worker !== inst.child || typeof cached.code !== 'string' || !cached.code ||
        !Number.isFinite(cached.ts) || now >= cached.ts + PAIRING_TTL_MS) return null;
    return cached;
}
function freshQr(inst) {
    return !!(inst && !inst.phoneNumber && ['starting','connecting'].includes(inst.status) &&
        typeof inst.qr === 'string' && inst.qr.length > 0);
}
function reuseQrAttempt(inst, now = Date.now()) {
    return !!(inst && !inst.phoneNumber && (freshQr(inst) ||
        (['starting','connecting'].includes(inst.status) && Number.isFinite(inst.connectionStartedAt) && now - inst.connectionStartedAt < 90000)));
}
function sessionStatus(inst, row, qr, pairing, now = Date.now()) {
    if (!inst) return row?.running ? 'connecting' : 'disconnected';
    const status = inst.status;
    if (status === 'online') return 'connected';
    if (status === 'stopped') return 'disconnected';
    if (status === 'error') return 'error';
    if (inst.phoneNumber) {
        if (pairing) return 'pairing';
        if (inst.pairingStartedAt && now - inst.pairingStartedAt >= PAIRING_TTL_MS) return 'pairing-expired';
        return 'pairing';
    }
    if (freshQr(inst)) return 'qr';
    if (status === 'offline') return 'reconnecting';
    return status === 'starting' ? 'connecting' : status || 'disconnected';
}
module.exports = { PAIRING_TTL_MS, normalizePhone, freshPairing, freshQr, reuseQrAttempt, sessionStatus };
