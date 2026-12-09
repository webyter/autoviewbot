'use strict';
// One same-origin CSRF source for the dashboard, registration and admin pages.
window.sessionApi = (() => {
    let state = null;
    let inflight = null;
    let generation = 0;
    function reset() { generation++; state = null; inflight = null; }
    function errorFor(response, data) {
        const error = new Error(data.error || data.message || `Request failed (${response.status})`);
        error.status = response.status;
        error.code = data.code;
        const value = response.headers.get('Retry-After');
        const seconds = value && /^\d+$/.test(value) ? Number(value) * 1000 : 0;
        const date = value && !seconds ? Date.parse(value) - Date.now() : 0;
        error.retryDelay = Math.max(0, seconds, Number.isFinite(date) ? date : 0);
        return error;
    }
    async function getToken() {
        if (state) return state;
        if (inflight) return inflight;
        const started = generation;
        const job = (async () => {
            const response = await fetch('/api/csrf', { cache: 'no-store', credentials: 'same-origin' });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw errorFor(response, data);
            if (typeof data.token !== 'string' || !data.token || !data.context) throw new Error('Could not initialize security token.');
            if (started !== generation) throw new Error('Session changed. Retry your action.');
            state = data;
            return data;
        })();
        inflight = job;
        try { return await job; }
        finally { if (inflight === job) inflight = null; }
    }
    async function api(path, options = {}) {
        const method = String(options.method || 'GET').toUpperCase();
        const write = !['GET','HEAD','OPTIONS'].includes(method);
        const started = generation;
        const authRoute = ['/api/login','/api/register','/api/logout'].includes(path);
        let initial = write ? await getToken() : null;
        const send = async token => {
            const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers };
            if (token) headers['X-CSRF-Token'] = token;
            const response = await fetch(path, { ...options, cache: 'no-store', credentials: 'same-origin', headers });
            const data = await response.json().catch(() => ({}));
            return { response, data };
        };
        let { response, data } = await send(initial?.token);
        if (write && response.status === 403 && data.code === 'CSRF_INVALID') {
            if (generation !== started) throw new Error('Session changed. Retry your action.');
            reset();
            const next = await getToken();
            // Only replay a request explicitly rejected before its handler,
            // and only for the same session. Never replay a mutation into
            // another account after a login/logout or expired cookie.
            if (next.context !== initial.context || next.authenticated !== initial.authenticated) {
                const error = new Error('Your session changed. Please sign in again or retry your action.');
                error.status = 401;
                throw error;
            }
            ({ response, data } = await send(next.token));
        }
        if (!response.ok) throw errorFor(response, data);
        if (authRoute && write) reset();
        return data;
    }
    return { api, reset };
})();
