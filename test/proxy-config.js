'use strict';
const assert = require('node:assert/strict');
const express = require('express');
const session = require('express-session');
const { trustProxy, secureCookiesEnabled } = require('../lib/proxy-config');

(async () => {
    const render = { RENDER: 'true', RENDER_SERVICE_TYPE: 'web', NODE_ENV: 'production' };
    assert.equal(trustProxy(render), 1);
    assert.equal(secureCookiesEnabled(render), true);
    assert.equal(trustProxy({...render, TRUST_PROXY: '0'}), false);
    assert.equal(trustProxy({NODE_ENV:'production'}), false);
    assert.equal(trustProxy({RENDER:'true',RENDER_SERVICE_TYPE:'worker'}), false);
    assert.equal(secureCookiesEnabled({NODE_ENV:'development'}), false);
    const app = express();
    app.set('trust proxy', trustProxy(render));
    app.use(session({secret:'test-only-secret',resave:false,saveUninitialized:false,cookie:{secure:secureCookiesEnabled(render),httpOnly:true,sameSite:'lax'}}));
    app.get('/', (req,res) => { req.session.test = true; res.json({secure:req.secure}); });
    const server = app.listen(0,'127.0.0.1');
    await new Promise(resolve => server.once('listening',resolve));
    try {
        const url = 'http://127.0.0.1:' + server.address().port;
        const tls = await fetch(url,{headers:{'X-Forwarded-Proto':'https'}});
        assert.equal((await tls.json()).secure,true);
        assert.match(tls.headers.get('set-cookie'),/; Secure/i);
        const plain = await fetch(url);
        assert.equal((await plain.json()).secure,false);
        assert.equal(plain.headers.get('set-cookie'),null);
    } finally { await new Promise(resolve=>server.close(resolve)); }
    console.log('Render proxy and secure-cookie tests passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
