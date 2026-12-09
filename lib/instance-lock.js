'use strict';
const fs = require('node:fs');
const path = require('node:path');
function acquireInstanceLock(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // O_EXCL makes creation atomic. Do not unlink a conflicting lock
    // automatically: two contenders could delete one another's live lock.
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (err) {
        if (err.code === 'EEXIST') throw new Error('Manager lock exists: ' + file + '. Verify that no manager is running before removing a stale lock.');
        throw err;
    }
    try { fs.writeFileSync(fd, String(process.pid)); }
    catch (err) { try { fs.unlinkSync(file); } catch {} throw err; }
    finally { fs.closeSync(fd); }
    let released = false;
    return () => {
        if (released) return;
        released = true;
        try { if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file); }
        catch {}
    };
}
module.exports = { acquireInstanceLock };
