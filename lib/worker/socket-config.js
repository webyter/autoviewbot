'use strict';

const crypto = require('crypto');

function resolveBrowserMode(userSettings) {
    const configured = String(userSettings?.browserMode || '').trim().toLowerCase();
    if (configured === 'android' || configured === 'web') return configured;
    const env = String(process.env.WA_BROWSER_MODE || '').trim().toLowerCase();
    if (env === 'android' || env === 'web') return env;
    return 'android';
}

function resolveBrowserTuple(Browsers, mode) {
    if (mode === 'android' && typeof Browsers?.android === 'function') {
        return Browsers.android('13');
    }
    return Browsers.ubuntu('Chrome');
}

function isAndroidBrowser(browser) {
    return Array.isArray(browser) && String(browser[1] || '').toLowerCase().includes('android');
}

async function requestAndroidCompanionPairingCode(sock, Baileys, cleanPhone) {
    const { bytesToCrockford, derivePairingCodeKey, aesEncryptCTR, jidEncode, S_WHATSAPP_NET } = Baileys || {};
    const creds = sock.authState?.creds;
    const canQuery = typeof bytesToCrockford === 'function'
        && typeof derivePairingCodeKey === 'function'
        && typeof aesEncryptCTR === 'function'
        && typeof jidEncode === 'function'
        && typeof S_WHATSAPP_NET === 'string'
        && typeof sock.query === 'function'
        && typeof sock.generateMessageTag === 'function'
        && creds?.pairingEphemeralKeyPair?.public
        && creds?.noiseKey?.public;
    if (!canQuery) return sock.requestPairingCode(cleanPhone);

    // Baileys sends companion_platform_id='9' (OTHER_WEB_CLIENT) and
    // companion_platform_display='Android (13)' for Browsers.android(), which
    // WhatsApp rejects with 400 bad-request. Send companion_hello with Chrome's
    // platform ID via query() so WhatsApp accepts the code while the socket
    // keeps its Android companion identity for view-once delivery.
    const pairingCode = bytesToCrockford(crypto.randomBytes(5));
    const prevPairingCode = creds.pairingCode;
    const prevMe = creds.me;
    const me = { id: jidEncode(cleanPhone, 's.whatsapp.net'), name: '~' };
    creds.pairingCode = pairingCode;
    creds.me = me;
    sock.ev?.emit?.('creds.update', creds);
    try {
        const salt = crypto.randomBytes(32);
        const randomIv = crypto.randomBytes(16);
        const key = await derivePairingCodeKey(pairingCode, salt);
        const ciphered = aesEncryptCTR(creds.pairingEphemeralKeyPair.public, key, randomIv);
        const wrapped = Buffer.concat([salt, randomIv, ciphered]);
        await sock.query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                id: sock.generateMessageTag(),
                xmlns: 'md'
            },
            content: [
                {
                    tag: 'link_code_companion_reg',
                    attrs: {
                        jid: creds.me.id,
                        stage: 'companion_hello',
                        should_show_push_notification: 'true'
                    },
                    content: [
                        { tag: 'link_code_pairing_wrapped_companion_ephemeral_pub', attrs: {}, content: wrapped },
                        { tag: 'companion_server_auth_key_pub', attrs: {}, content: creds.noiseKey.public },
                        { tag: 'companion_platform_id', attrs: {}, content: '1' },
                        { tag: 'companion_platform_display', attrs: {}, content: 'Chrome (Mac OS)' },
                        { tag: 'link_code_pairing_nonce', attrs: {}, content: Buffer.alloc(1) }
                    ]
                }
            ]
        });
        return pairingCode;
    } catch (err) {
        if (creds.pairingCode === pairingCode && creds.me === me) {
            creds.pairingCode = prevPairingCode;
            creds.me = prevMe;
            sock.ev?.emit?.('creds.update', creds);
        }
        throw err;
    }
}

module.exports = {
    resolveBrowserMode,
    resolveBrowserTuple,
    isAndroidBrowser,
    requestAndroidCompanionPairingCode
};
