'use strict';
const { fork } = require('node:child_process');
const path = require('node:path');
const stopping = new WeakMap();

function forkWorker(username, phone, script = path.join(__dirname, '..', 'bot_worker.js'), settings) {
    const args = [username];
    if (phone) args.push(String(phone).replace(/\D/g, ''));
    const options = { silent: true };
    if (settings) options.env = { ...process.env, AV_MANAGED_WORKER: "1" };
    const mem = parseInt(process.env.WORKER_MEM_MB, 10);
    const flags = [];
    if (process.env.WORKER_COMPACT !== '0') flags.push('--optimize-for-size', '--max-semi-space-size=2');
    if (Number.isFinite(mem) && mem > 0) flags.push('--max-old-space-size=' + mem);
    if (flags.length) options.execArgv = flags;
    const child = fork(script, args, options);
    if (settings && child.pid) {
        child.send({ type: 'INIT', settings }, err => {
            if (err && !hasExited(child)) child.kill('SIGTERM');
        });
    }
    child.stderr?.pipe(process.stderr);
    child.stdout?.resume();
    return child;
}

function hasExited(child) {
    return child.exitCode != null || child.signalCode != null || !child.pid;
}
function stopWorker(child, graceMs = 6000, killMs = 3000) {
    if (!child || hasExited(child)) return Promise.resolve();
    if (stopping.has(child)) return stopping.get(child);
    const operation = new Promise((resolve, reject) => {
        let grace, deadline;
        const finish = err => {
            clearTimeout(grace); clearTimeout(deadline);
            child.removeListener('exit', onExit);
            if (err) reject(err); else resolve();
        };
        const onExit = () => finish();
        child.once('exit', onExit);
        grace = setTimeout(() => {
            try { if (!hasExited(child)) child.kill('SIGKILL'); } catch {}
        }, graceMs);
        deadline = setTimeout(() => {
            if (hasExited(child)) finish();
            else finish(Object.assign(new Error('Previous worker has not exited; retry later.'), { status: 503 }));
        }, graceMs + killMs);
        try { child.kill('SIGTERM'); } catch {}
        if (hasExited(child)) finish();
    });
    stopping.set(child, operation);
    operation.then(() => stopping.delete(child), () => stopping.delete(child));
    return operation;
}
function restartPlan(previous = 0, uptimeMs) {
    const failures = uptimeMs >= 60000 ? 1 : previous + 1;
    if (failures > 5) return null;
    return { failures, delay: 3000 * 2 ** (failures - 1) };
}

function requestLogout(child, timeout = 5000) {
    return new Promise(resolve => {
        const timer = setTimeout(() => finish(false), timeout);
        function finish(sent) {
            clearTimeout(timer);
            child.off('message', onMessage);
            child.off('exit', onExit);
            resolve(sent);
        }
        function onExit() { finish(false); }
        function onMessage(msg) {
            if (msg?.type === 'UNLINK_RESULT') finish(msg.ok === true);
        }
        child.on('message', onMessage);
        child.once('exit', onExit);
        try { child.send({type:'UNLINK'}, err => { if (err) finish(false); }); }
        catch { finish(false); }
    });
}

module.exports = { requestLogout, restartPlan, forkWorker, stopWorker, hasExited };
