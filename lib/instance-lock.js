'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function conflict(file) {
    return new Error('Manager lock exists: ' + file + '. Verify that no manager is running before removing a stale lock.');
}

// Linux flock is attached to the open file description shared with fd 3.
// Keep that descriptor open for the manager lifetime, including PID cleanup.
// Never unlink the guard inode, even during normal shutdown.
function acquireGuard(file) {
    if (process.platform !== 'linux') return null;
    const fd = fs.openSync(file + '.guard', 'a+', 0o600);
    try {
        const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
        if (result.error?.code === 'ENOENT') {
            fs.closeSync(fd);
            return null;
        }
        if (result.error) throw result.error;
        if (result.status === 1) throw conflict(file);
        if (result.status !== 0) throw new Error('Manager guard failed: ' + result.stderr);
        return fd;
    } catch (err) {
        fs.closeSync(fd);
        throw err;
    }
}

function acquireInstanceLock(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const guard = acquireGuard(file);
    const pid = String(process.pid);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        try { if (fs.readFileSync(file, 'utf8') === pid) fs.unlinkSync(file); }
        catch {}
        finally { if (guard !== null) fs.closeSync(guard); }
    };
    let createdFile = false;
    try {
        if (guard !== null && fs.existsSync(file)) {
            const owner = fs.readFileSync(file, 'utf8');
            // Legacy and unrecognized markers require manual verification.
            if (!/^[1-9]\d{0,9}$/.test(owner) || fs.readFileSync(guard, 'utf8') !== owner) throw conflict(file);
            if (owner !== pid) {
                try { process.kill(Number(owner), 0); throw conflict(file); }
                catch (err) { if (err.code !== 'ESRCH') throw conflict(file); }
            }
            fs.unlinkSync(file);
        }
        fs.writeFileSync(file, pid, { flag: 'wx', mode: 0o600 });
        createdFile = true;
        if (guard !== null) {
            fs.ftruncateSync(guard);
            fs.writeFileSync(guard, pid);
        }
        return release;
    } catch (err) {
        if (createdFile) {
            try { if (fs.readFileSync(file, 'utf8') === pid) fs.unlinkSync(file); } catch {}
        }
        if (guard !== null) fs.closeSync(guard);
        if (err.code === 'EEXIST') throw conflict(file);
        throw err;
    }
}
module.exports = { acquireInstanceLock };
