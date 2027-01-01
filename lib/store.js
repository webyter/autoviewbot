'use strict';

// lib/store.js — durable, bounded recovery cache.
//
// The worker's message/status caches were pure in-memory Maps, so every
// restart wiped them: `.vv` (view-once reveal) and anti-delete recovery only
// worked for messages received in the CURRENT session. WhatsApp's own CDN
// keeps expired media recoverable through the sender's device (see
// lib/media.js), so keeping the metadata around is what makes that
// recoverable.
//
// Design:
// - One JSON file per user: session/<user>/recovery-cache.json
// - Bounded (maxMessages / maxStatuses) and TTL'd — never grows unbounded.
// - Writes are debounced (coalesced) and atomic (tmp file + rename).
// - A failed write NEVER throws into the message path: recovery is best
//   effort and must not break message handling.
// - Media payloads are stored as-is (mediaKey/directPath/url) so the reupload
//   handshake can still work; the file inherits the process umask (0077).

const fs = require('fs');
const { serialize, deserialize } = require('node:v8');
const path = require('path');

const DEFAULT_MAX_MESSAGES = 300;
const DEFAULT_MAX_STATUSES = 200;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SAVE_DEBOUNCE_MS = 10000; // coalesce writes; the cache can be ~1 MB

// Buffers (mediaKey, etc.) must survive JSON round-tripping. JSON.stringify
// turns a Buffer into {"type":"Buffer","data":[...]}, which Baileys can NOT
// use — getMediaKeys() would derive the wrong keys and the download (and the
// re-upload handshake) would fail after a restart. Encode them explicitly.
const B64_MARKER = '__av_b64__';

function encodeBuffers(value, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return { [B64_MARKER]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
    }
    if (typeof value === 'object') {
        if (seen.has(value)) return undefined;
        seen.add(value);
        if (Array.isArray(value)) return value.map(v => encodeBuffers(v, seen));
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            const encoded = encodeBuffers(v, seen);
            if (encoded !== undefined) out[k] = encoded;
        }
        return out;
    }
    return value;
}

function decodeBuffers(value) {
    if (value === null || value === undefined) return value;
    // A Buffer/Uint8Array is already binary — never walk it (that would turn
    // it into a plain object and destroy the media key).
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
    if (typeof value === 'object' && !Array.isArray(value) && typeof value[B64_MARKER] === 'string') {
        return Buffer.from(value[B64_MARKER], 'base64');
    }
    if (Array.isArray(value)) return value.map(decodeBuffers);
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = decodeBuffers(v);
        return out;
    }
    return value;
}

const MEDIA_ENVELOPES = [
    'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension',
    'documentWithCaptionMessage', 'groupMentionedMessage', 'editedMessage',
    'associatedChildMessage', 'groupStatusMessageV2'
];
const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

function unwrapForScore(message) {
    let cur = message;
    for (let depth = 0; cur && typeof cur === 'object' && depth < 12; depth++) {
        if (MEDIA_KEYS.some(key => cur[key] && typeof cur[key] === 'object')) return cur;
        const wrapper = MEDIA_ENVELOPES.find(name => cur[name]?.message && typeof cur[name].message === 'object');
        if (wrapper) cur = cur[wrapper].message;
        else if (cur.message && typeof cur.message === 'object') cur = cur.message;
        else return null;
    }
    return null;
}

function decodeMediaKeyBytes(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return raw;
    if (typeof raw === 'string') {
        try { return Buffer.from(raw, 'base64'); } catch { return null; }
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        if (typeof raw[B64_MARKER] === 'string') {
            try { return Buffer.from(raw[B64_MARKER], 'base64'); } catch { return null; }
        }
        if (raw.type === 'Buffer' && Array.isArray(raw.data) && raw.data.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
            return Buffer.from(raw.data);
        }
    }
    return null;
}

function hasNonEmptyBytes(value) {
    const bytes = decodeMediaKeyBytes(value);
    return Boolean(bytes && bytes.length > 0);
}

function mediaPayloadScore(message) {
    const inner = unwrapForScore(message);
    if (!inner) return 0;
    const key = MEDIA_KEYS.find(name => inner[name] && typeof inner[name] === 'object');
    if (!key) return 0;
    const media = inner[key];
    const keyBytes = decodeMediaKeyBytes(media.mediaKey);
    const hasValidKey = Boolean(keyBytes && keyBytes.length === 32);
    const hasLocation = Boolean(media.url || media.directPath);
    const hasThumb = hasNonEmptyBytes(media.jpegThumbnail);
    return (hasValidKey ? 4 : 0) + (hasLocation ? 2 : 0) + (hasThumb ? 1 : 0);
}

function shouldRetainExisting(existingMessage, incomingMessage) {
    if (!existingMessage || typeof existingMessage !== 'object') return false;
    if (!incomingMessage || typeof incomingMessage !== 'object' || Object.keys(incomingMessage).length === 0) {
        return Object.keys(existingMessage).length > 0;
    }
    return mediaPayloadScore(existingMessage) > mediaPayloadScore(incomingMessage);
}

class RecoveryCache {
    /**
     * @param {object} opts
     * @param {string} opts.file            path of the cache file
     * @param {number} [opts.maxMessages]
     * @param {number} [opts.maxStatuses]
     * @param {number} [opts.ttlMs]
     */
    constructor(opts) {
        this.file = opts.file;
        this.maxMessages = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
        this.maxStatuses = opts.maxStatuses ?? DEFAULT_MAX_STATUSES;
        this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
        // One private binary snapshot per entry. Copying out of the incoming
        // protobuf releases its backing network buffer. Base64 is disk-only.
        this.messages = new Map();
        this.statuses = new Map();
        this.maxMessageBytes = opts.maxMessageBytes ?? 4 * 1024 * 1024;
        this.maxStatusBytes = opts.maxStatusBytes ?? 2 * 1024 * 1024;
        this.messageBytes = 0;
        this.statusBytes = 0;
        this._timer = null;
        this._dirty = false;
        this._log = opts.log || (() => {});
    }

    load() {
        try {
            if (!this.file || !fs.existsSync(this.file)) return false;
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            for (const [kind, entries] of [['messages', raw?.messages], ['statuses', raw?.statuses]]) {
                if (!Array.isArray(entries)) continue;
                for (const e of entries) {
                    if (!e?.id || !e.message || !Number.isFinite(e.ts) || Date.now() - e.ts > this.ttlMs) continue;
                    this._insert(kind, { ...e, message: decodeBuffers(e.message) });
                }
            }
            this._log(`loaded ${this.messages.size} messages / ${this.statuses.size} statuses from cache`);
            return true;
        } catch (e) {
            this._log('cache load failed: ' + e.message);
            return false;
        }
    }

    close({ discard = false } = {}) {
        if (discard) this._dirty = false;
        this.flush();
        this.closed = true;
        this.messages.clear();
        this.statuses.clear();
        this.messageBytes = this.statusBytes = 0;
    }

    scheduleSave() {
        if (this.closed) return;
        this._dirty = true;
        if (this._timer) return;
        this._timer = setTimeout(() => {
            this._timer = null;
            this.save();
        }, SAVE_DEBOUNCE_MS);
        if (this._timer.unref) this._timer.unref();
    }

    save() {
        if (!this.file || !this._dirty) return false;
        this._dirty = false;
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = this.file + '.tmp.' + process.pid;
            // Keep the existing v1 JSON format without allocating a second
            // cache-sized string and UTF-8 buffer for each periodic flush.
            let fd;
            try {
                fd = fs.openSync(tmp, 'w', 0o600);
                const write = part => fs.writeFileSync(fd, part);
                write('{"v":1,"savedAt":' + Date.now());
                for (const kind of ['messages', 'statuses']) {
                    write(',"' + kind + '":[');
                    let comma = '';
                    for (const { data } of this[kind].values()) {
                        try {
                            const entry = deserialize(data);
                            entry.message = encodeBuffers(entry.message);
                            write(comma + JSON.stringify(entry));
                            comma = ',';
                        } catch (entryErr) {
                            this._log('cache entry skipped during save: ' + entryErr.message);
                        }
                    }
                    write(']');
                }
                write('}');
            } finally {
                if (fd !== undefined) fs.closeSync(fd);
            }
            fs.renameSync(tmp, this.file);
            return true;
        } catch (e) {
            try { fs.unlinkSync(this.file + '.tmp.' + process.pid); } catch {}
            this._dirty = true;
            this._log('cache save failed: ' + e.message);
            return false;
        }
    }

    flush() {
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        if (this._dirty) this.save();
    }

    clear() {
        this.messages.clear();
        this.statuses.clear();
        this.messageBytes = this.statusBytes = 0;
        this._dirty = true;
        this.scheduleSave();
    }

    _remove(kind, id) {
        const row = this[kind].get(id);
        if (!row) return;
        this[kind].delete(id);
        this[kind === 'messages' ? 'messageBytes' : 'statusBytes'] -= row.data.length;
    }

    _insert(kind, entry) {
        const messages = kind === 'messages';
        const limit = messages ? this.maxMessages : this.maxStatuses;
        const budget = messages ? this.maxMessageBytes : this.maxStatusBytes;
        const bytes = messages ? 'messageBytes' : 'statusBytes';
        const map = this[kind];
        const snapshot = serialize(entry);
        if (snapshot.length > budget || limit <= 0) return false;
        // The serializer may reserve nearly twice the payload capacity.
        const data = Buffer.allocUnsafeSlow(snapshot.length);
        snapshot.copy(data);
        this._remove(kind, entry.id);
        map.set(entry.id, { ts: entry.ts, data });
        this[bytes] += data.length;
        while (map.size > limit || this[bytes] > budget) {
            this._remove(kind, map.keys().next().value);
        }
        return true;
    }

    _put(kind, id, message, key, ts = Date.now()) {
        if (this.closed || !id || !message) return;
        try {
            const existingRow = this._lookup(kind, id);
            if (existingRow) {
                const existing = deserialize(Buffer.from(existingRow.data));
                if (shouldRetainExisting(existing?.message, message)) return;
            }
            if (this._insert(kind, { id, key: key || message.key || null, message, ts })) this.scheduleSave();
        } catch (e) {
            this._log('cache insert failed: ' + e.message);
        }
    }

    _lookup(kind, id) {
        const row = this[kind].get(id);
        if (!row) return null;
        if (Date.now() - row.ts <= this.ttlMs) return row;
        this._remove(kind, id);
        this.scheduleSave();
        return null;
    }

    putMessage(id, message, key) { this._put('messages', id, message, key); }
    putStatus(id, message, key, timestamp) {
        const ms = Number(timestamp?.toNumber?.() ?? timestamp) * 1000;
        this._put('statuses', id, message, key, Number.isFinite(ms) && ms > 0 ? ms : Date.now());
    }
    hasMessage(id) { return !!this._lookup('messages', id); }
    hasStatus(id) { return !!this._lookup('statuses', id); }
    getMessage(id) {
        const row = this._lookup('messages', id);
        return row ? deserialize(Buffer.from(row.data)) : null;
    }
    getStatus(id) {
        const row = this._lookup('statuses', id);
        return row ? deserialize(Buffer.from(row.data)) : null;
    }
    *statusEntries() {
        // Snapshot only IDs so a slow network consumer cannot pin evicted media.
        for (const id of [...this.statuses.keys()]) {
            const entry = this.getStatus(id);
            if (entry) yield entry;
        }
    }
    listStatuses() { return [...this.statusEntries()]; }

    stats() {
        return {
            messages: this.messages.size,
            statuses: this.statuses.size,
            messageBytes: this.messageBytes,
            statusBytes: this.statusBytes,
            file: this.file,
            ttlDays: Math.round(this.ttlMs / 86400000)
        };
    }

    purgeExpired() {
        for (const kind of ['messages', 'statuses']) {
            for (const id of this[kind].keys()) this._lookup(kind, id);
        }
    }
}

module.exports = { RecoveryCache, DEFAULT_TTL_MS, DEFAULT_MAX_MESSAGES, DEFAULT_MAX_STATUSES, mediaPayloadScore, shouldRetainExisting };
