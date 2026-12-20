'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
(async () => {
    const b = await import('baileys');
    assert.equal(typeof (b.makeWASocket || b.default), 'function');
    for (const name of ['useMultiFileAuthState','jidNormalizedUser','initAuthCreds','downloadContentFromMessage','isLidUser','isPnUser','isJidNewsletter']) assert.equal(typeof b[name], 'function', name);
    assert.ok(b.proto && b.Browsers && b.DisconnectReason);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'av-baileys-auth-'));
    try {
        const first = await b.useMultiFileAuthState(dir);
        const id = first.state.creds.registrationId;
        await first.saveCreds();
        const reopened = await b.useMultiFileAuthState(dir);
        assert.equal(reopened.state.creds.registrationId,id);
        assert.equal(reopened.state.creds.registered,false);
        const {linkedCredentials} = require('../lib/account-policy');
        const creds = reopened.state.creds;
        creds.me = {id:'15550000001:3@s.whatsapp.net'};
        assert.equal(linkedCredentials(creds),false);
        creds.account = {details:Buffer.alloc(10), accountSignature:Buffer.alloc(64)};
        await reopened.saveCreds();
        assert.equal(linkedCredentials(creds),true);
        const stored = JSON.parse(fs.readFileSync(path.join(dir,'creds.json'),'utf8'));
        assert.equal(linkedCredentials(stored),true);
        stored.account.accountSignature.data = 'incomplete';
        assert.equal(linkedCredentials(stored),false);
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    console.log('Baileys exports and auth persistence verified without a live connection');
})().catch(err=>{console.error(err);process.exitCode=1;});
