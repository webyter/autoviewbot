// Account storage in JSON with a shared, serialized write queue.
const fs = require('fs');
const path = require('path');
const { accessMode } = require('./command-access');

const SESSION_BASE = process.env.SESSION_DIR || path.join(__dirname, '..', 'session');
const DB_PATH = path.join(SESSION_BASE, 'users.json');

if (!fs.existsSync(SESSION_BASE)) fs.mkdirSync(SESSION_BASE, { recursive: true });

// Migration: if session/users.json doesn't exist, import from data/users.json
if (!fs.existsSync(DB_PATH)) {
    const legacyDB = path.join(__dirname, '..', 'data', 'users.json');
    if (fs.existsSync(legacyDB)) {
        console.log('[Manager] Migrating data/users.json → session/users.json');
        fs.copyFileSync(legacyDB, DB_PATH);
        try { fs.unlinkSync(legacyDB); } catch (e) {}
    } else {
        fs.writeFileSync(DB_PATH, '{}', { mode: 0o600, flag: 'wx', flush: true });
    }
}

// Admin bootstrap: grant admin to usernames listed in ADMIN_USERNAMES (comma separated).
// Applied on every startup and at registration, so existing accounts get promoted on restart.
function adminUsernameList() {
    return (process.env.ADMIN_USERNAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function syncAdminUsers() {
    const list = adminUsernameList();
    if (!list.length) return;
    runExclusive(async () => {
        let db;
        try { db = loadDB(); } catch { return; }
        let changed = false;
        for (const u of list) {
            if (Object.hasOwn(db, u) && (!db[u].isAdmin || db[u].suspended || db[u].blockedFeatures?.length)) {
                db[u].isAdmin = true;
                db[u].suspended = false;
                db[u].blockedFeatures = [];
                changed = true;
                console.log(`[Admin] Granted admin to '${u}' via ADMIN_USERNAMES`);
            }
        }
        if (changed) await saveDB(db);
    }).catch(() => {});
}

// Cache only a validated immutable snapshot. Atomic file replacements and
// external edits invalidate it immediately; errors still fail closed.
let snapshot = null;
let snapshotStamp = null;
function freezeJSON(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freezeJSON(child);
        Object.freeze(value);
    }
    return value;
}
function jsonStamp() {
    const stat = fs.statSync(DB_PATH, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
function validate(data, migrate = false) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid user database');
    // Validate account records before caching or scheduling any workers.
    // Old accounts may omit individual fields, but strings such as "false"
    // must never grant admin privileges or start a worker.
    for (const row of Object.values(data)) {
        if (!row || typeof row !== 'object' || Array.isArray(row) ||
            ('isAdmin' in row && typeof row.isAdmin !== 'boolean') ||
            ('running' in row && typeof row.running !== 'boolean') ||
            (row.rentalExpiresAt != null && (!Number.isFinite(row.rentalExpiresAt) ||
                !Number.isFinite(new Date(row.rentalExpiresAt).getTime())))) {
            throw new Error('Invalid account record');
        }
        if (migrate && !row.modeVersion && ('mode' in row || 'admins' in row)) {
            row.mode = accessMode(row);
            row.modeVersion = 2;
        }
    }
    return data;
}
function readDB() {
    try {
        const stamp = jsonStamp();
        if (snapshot && snapshotStamp === stamp) return snapshot;
        const data = validate(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')), true);
        snapshot = freezeJSON(data);
        snapshotStamp = stamp;
        return snapshot;
    } catch (e) {
        // FAIL CLOSED: a read/parse error (EMFILE, EACCES, truncated file) must
        // never look like "no users" — that would hand an uninvited admin
        // account to a stranger and let saveDB() wipe every real account.
        // Throwing is caught by express (-> 500) and by dbTransaction (-> no
        // save), both of which are safe outcomes.
        snapshot = null;
        snapshotStamp = null;
        console.error('[Manager] DB Load Error (failing closed):', e.message);
        throw new Error('DB_UNAVAILABLE');
    }
}

// Mutating callers retain the old detached-object contract.
function loadDB() { return structuredClone(readDB()); }

let dbQueue = Promise.resolve();
let saveQueue = Promise.resolve();
syncAdminUsers();
function saveDB(data) {
    // The caller's promise must reject on a failed write, otherwise
    // dbTransaction() reports success for a save that never hit the disk
    // (audit L7 was only half fixed). The shared queue itself stays resolved
    // so one failed save can't wedge every future write.
    const run = saveQueue.then(() => {
        const tmp = DB_PATH + '.tmp.' + process.pid;
        // Reject bad mutations before opening the temporary file. The previous
        // snapshot remains usable and a later transaction can still commit.
        validate(data);
        const body = JSON.stringify(data);
        // The manager owns the write queue and instance lock. A hard-killed
        // predecessor can leave the same PID's unfinished file in a container.
        try { fs.unlinkSync(tmp); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
        const fd = fs.openSync(tmp, 'wx', 0o600);
        try {
            try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); }
            finally { fs.closeSync(fd); }
            fs.renameSync(tmp, DB_PATH);
        } catch (err) {
            try { fs.unlinkSync(tmp); } catch {}
            throw err;
        }
        snapshot = null;
        snapshotStamp = null;
    });
    saveQueue = run.catch(e => {
        console.error('[Manager] DB Save Error:', e.message);
    });
    return run;
}

function dbTransaction(fn) {
    dbQueue = dbQueue.then(async () => {
        const data = loadDB();
        await fn(data);
        await saveDB(data);
        return true;
    }).catch(e => {
        console.error('[Manager] DB Transaction Error:', e.message);
        return false; // (audit L7) callers can await and react to failure
    });
    return dbQueue;
}


// Queue primitive for other stores (invites) that must serialize on the SAME
// queue as user-DB writes — mutations must never interleave with a register
// handler's atomic consume.
function runExclusive(fn) {
    // Propagate the failure to the caller (invite handlers must not report a
    // create/revoke as successful when the write threw), while keeping the
    // shared queue alive for the next operation.
    const run = dbQueue.then(fn);
    dbQueue = run.catch(e => {
        console.error('[Manager] Queue Error:', e.message);
    });
    return run;
}

// Invite codes are only demanded once the first account exists — a fresh
// install has a chicken-and-egg problem otherwise. The first signup is the
// admin (via ADMIN_USERNAMES). On a DB error this fails closed (invite
// required) rather than open.
function inviteRequired() {
    try { return Object.keys(readDB()).length > 0; }
    catch (e) { return true; }
}

module.exports = {
    SESSION_BASE,
    DB_PATH,
    adminUsernameList,
    syncAdminUsers,
    loadDB,
    readDB,
    saveDB,
    dbTransaction,
    runExclusive,
    inviteRequired,
};
