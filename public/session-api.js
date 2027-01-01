'use strict';
// One same-origin CSRF source for the dashboard, registration and admin pages.
window.sessionApi = (() => {
    let state = null;
    let inflight = null;
    let generation = 0;
    let pageSession = null;
    function invalidateToken() { generation++; state = null; inflight = null; }
    function reset() { invalidateToken(); pageSession = null; }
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
    async function request(path, options) {
        const signal = options.signal || globalThis.AbortSignal?.timeout?.(30000);
        try {
            const response = await fetch(path, { ...options, signal, cache: 'no-store', credentials: 'same-origin' });
            const data = await response.json().catch(() => null);
            // An HTML proxy/login page with status 200 is not a successful save.
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                if (signal?.aborted) throw signal.reason;
                if (!response.ok) throw errorFor(response, {});
                throw new Error('Unexpected server response. Refresh to check whether the change was saved.');
            }
            return { response, data };
        } catch (error) {
            if (error?.name === 'TimeoutError') throw new Error('Request timed out. Refresh to check the latest state.');
            throw error;
        }
    }
    async function getToken() {
        if (state) return state;
        if (inflight) return inflight;
        const started = generation;
        const job = (async () => {
            const { response, data } = await request('/api/csrf', {});
            if (!response.ok) throw errorFor(response, data);
            if (typeof data.token !== 'string' || !data.token || !data.context) throw new Error('Could not initialize security token.');
            if (started !== generation) throw new Error('Session changed. Retry your action.');
            // A rejected refresh must never leave the next account's token
            // available to a queued autosave or another click on this page.
            if (pageSession && (pageSession.context !== data.context || pageSession.authenticated !== data.authenticated)) {
                const error = new Error('Your session changed. Reload the page before making changes.');
                error.status = 401;
                throw error;
            }
            pageSession = { context: data.context, authenticated: data.authenticated };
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
        // Bind the page when loading protected data, before the first edit.
        const protectedRead = !write && /^\/api\/(sessions?|admin|notifications)(?:\/|$)/.test(path);
        const initial = write || protectedRead ? await getToken() : null;
        const send = async token => {
            const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers };
            if (token) headers['X-CSRF-Token'] = token;
            if (protectedRead) headers['X-Session-Context'] = initial.context;
            return request(path, { ...options, headers });
        };
        let { response, data } = await send(write ? initial.token : undefined);
        if (write && response.status === 403 && data.code === 'CSRF_INVALID') {
            if (generation !== started) throw new Error('Session changed. Retry your action.');
            // Only replay a request explicitly rejected before its handler.
            // Keep the original page identity even when token refresh fails.
            invalidateToken();
            const next = await getToken();
            ({ response, data } = await send(next.token));
        }
        if (!response.ok) throw errorFor(response, data);
        if ((authRoute || path === '/api/account/password') && write) reset();
        return data;
    }
    return { api, reset, getContext: () => pageSession?.context || null, isAuthenticated: async () => (await getToken()).authenticated === true };
})();
