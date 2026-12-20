'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname,'../public/session-api.js'),'utf8');
const response = (status, data) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => data });
function fixture() {
    const requests = [];
    let state = { token: 'a', context: 'session1', authenticated: true };
    let rejectNext = false, nextState;
    const sandbox = { window: {}, fetch: async (url, opts) => {
        requests.push({ url, opts });
        if (url === '/api/csrf') return response(200, { ...state });
        if (rejectNext) {
            rejectNext = false;
            state = nextState;
            return response(403, { code: 'CSRF_INVALID', message: 'Invalid CSRF' });
        }
        return response(200, { ok: true });
    }};
    vm.runInNewContext(src, sandbox);
    return { ...sandbox.window.sessionApi, requests, reject: s => { rejectNext = true; nextState = s; } };
}
(async () => {
    const f = fixture();
    await Promise.all([f.api('/api/settings',{method:'PATCH',body:'{}'}),f.api('/api/settings',{method:'PATCH',body:'{}'})]);
    assert.equal(f.requests.filter(r=>r.url === '/api/csrf').length,1);
    assert.equal(f.requests[1].opts.headers['X-CSRF-Token'],'a');
    f.reject({ token:'b',context:'session1',authenticated:true });
    await f.api('/api/settings',{method:'PATCH',body:'{}'});
    assert.equal(f.requests.at(-1).opts.headers['X-CSRF-Token'],'b');
    assert.equal(f.requests.filter(r=>r.url === '/api/settings').length,4);
    f.reject({ token:'c',context:'session2',authenticated:true });
    await assert.rejects(f.api('/api/settings',{method:'PATCH',body:'{}'}), e=>e.status === 401);
    assert.equal(f.requests.at(-1).url,'/api/csrf','do not replay writes in another session');
    assert.equal(f.requests.filter(r=>r.url === '/api/settings').length,5);
    // A later click or queued autosave still belongs to the original page.
    await assert.rejects(f.api('/api/settings',{method:'PATCH',body:'{}'}), e=>e.status === 401);
    assert.equal(f.requests.filter(r=>r.url === '/api/settings').length,5);
    f.reset();
    await f.api('/api/logout',{method:'POST',body:'{}'});
    await f.api('/api/login',{method:'POST',body:'{}'});
    assert.equal(f.requests.filter(r=>r.url === '/api/csrf').length,6);
    console.log('CSRF client checks passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
