'use strict';

const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { downloadMediaToFile } = require('./media');

// Only ordinary direct-chat media may enter ChatAI. Inspect the original
// envelope before the worker unwraps messages for the other handlers.
function ordinaryMedia(raw, field) {
    for (let i = 0; i < 8 && raw?.ephemeralMessage; i++) raw = raw.ephemeralMessage.message;
    return !!raw?.[field] && !raw[field].viewOnce;
}

async function imageData(sock, library, message) {
    const file = await downloadMediaToFile(sock, library, {
        key: message.key, media: message.message.imageMessage,
        protoKey: 'imageMessage', maxBytes: 3 * 1024 * 1024, timeoutMs: 15000
    });
    try {
        const bytes = await fs.readFile(file.path);
        const magic = bytes.subarray(0,8).toString('hex');
        const type = magic.startsWith('ffd8ff') ? 'jpeg' : magic === '89504e470d0a1a0a' ? 'png' : null;
        if (!type) throw Error('Unsupported chat image format');
        return 'data:image/' + type + ';base64,' + bytes.toString('base64');
    } finally { file.cleanup(); }
}

// WhatsApp voice notes use Opus in Ogg. Pipe both directions so the
// synthesized reply is never written to disk.
function encodeVoice(wav) {
    if (wav.toString('ascii',0,4) !== 'RIFF' || wav.toString('ascii',8,12) !== 'WAVE') {
        return Promise.reject(Error('Invalid audio response'));
    }
    return new Promise((resolve,reject) => {
        const proc = execFile(process.env.FFMPEG_PATH || 'ffmpeg', [
            '-nostdin','-v','error','-protocol_whitelist','pipe','-f','wav','-i','pipe:0',
            '-vn','-ac','1','-ar','48000','-c:a','libopus','-b:a','32k','-f','ogg','pipe:1'
        ], { timeout: 10000, maxBuffer: 1024*1024, encoding:'buffer' }, (err,output) => {
            if (err || output.toString('ascii',0,4) !== 'OggS') return reject(Error('Voice encoding unavailable'));
            resolve(output);
        });
        proc.stdin.on('error', () => {}); // The callback reports an unavailable encoder.
        proc.stdin.end(wav);
    });
}

module.exports = { ordinaryMedia, imageData, encodeVoice };
