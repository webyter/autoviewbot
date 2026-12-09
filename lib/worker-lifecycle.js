'use strict';
const stopping = new WeakMap();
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
module.exports = { stopWorker, hasExited };
