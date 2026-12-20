'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

async function run() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-guards-'));
    process.env.SESSION_DIR = dir;
    process.env.CONFIG_ENV_FILES = path.join(dir, 'none');
    process.env.GROQ_API_KEY = 'offline-test-key';
    delete process.env.AV_NO_AUTOSTART;
    const ev = new EventEmitter(), rejected = [], downloads = [], replies = [];
    const key = Buffer.alloc(32);
    const reports = [];
    const keyStore = { set: async () => {} };
    fs.mkdirSync(path.join(dir, 'offline'));
    const oldKey = path.join(dir,'offline','session-existing.json');
    fs.writeFileSync(oldKey, '{}');
    fs.utimesSync(oldKey, 1, 1);
    let release, blockedChat, releaseChat;
    const blocked = new Promise(resolve => { releaseChat = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const createAccount = require('../bot_worker');
    const account = createAccount({
        userId: 'offline', send(msg) { if (msg.type === 'ACTIVITY') reports.push(msg.data); }, exit() {},
        loadLibrary: async () => ({
            Browsers: { ubuntu: () => [] }, DisconnectReason: { loggedOut: 401 },
            proto: { WebMessageInfo: { StubType: { CIPHERTEXT: 2 } } },
            jidNormalizedUser: jid => jid, isLidUser: jid => jid.endsWith('@lid'),
            isPnUser: jid => jid.endsWith('@s.whatsapp.net'), isJidNewsletter: () => false,
            useMultiFileAuthState: async () => ({ state: { creds: { me: {name:"Owner Profile",id:"15550000006@s.whatsapp.net",lid:"90006@lid"} }, keys: keyStore } }),
            makeWASocket: () => ({
                ev, ws: new EventEmitter(), end: async () => {},
                signalRepository: { lidMapping: { getPNForLID: async lid =>
                    lid === 'mapped@lid' ? '15550000001@s.whatsapp.net' : null } },
                rejectCall: async id => rejected.push(id),
                query: async () => ({ tag: 'iq', attrs: { type: 'result' } }),
                sendMessage: async (to, content) => {
                    if (to === blockedChat) await blocked;
                    replies.push({ to, text: content.text });
                }
            }),
            downloadContentFromMessage: async media => {
                downloads.push(media.directPath);
                await pending;
                // Fail locally before any transcription service is contacted.
                throw Object.assign(new Error('offline fixture'), { code: 'MEDIA_TOO_LARGE' });
            }
        })
    });
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(fs.existsSync(oldKey), 'age must not invalidate stored session keys');
        await account.receive({type:'SETTINGS', settings:{
            anticall:true, admins:['15550000001'], autoreply:true, voiceNotes:true
        }});
        const callers = ['15550000001:4@s.whatsapp.net', '215550000001@s.whatsapp.net',
            '15550000001@lid', 'mapped@lid', 'other@lid'];
        await ev.listeners('call')[0](callers.map((from, id) => ({
            id, from, status:'offer', callerPn: id === 4 ? '15550000001' : undefined
        })));
        assert.deepEqual(rejected, [1, 2]);
        const upsert = ev.listeners('messages.upsert')[0];
        // Live self-chat messages use the owner's LID. A replay after a
        // reconnect must not trigger the command a second time.
        const self = '123456789@lid';
        const ping = {
            key: { id: 'self-ping', remoteJid: self, fromMe: true },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: '.ping' }
        };
        await upsert({ type: 'notify', messages: [ping] });
        await upsert({ type: 'append', messages: [ping] });
        assert.equal(replies.length, 1);
        assert.equal(replies[0].to, self);
        assert.match(replies[0].text, /Socket\s+`\d+ ms`/);
        console.log('Live self-chat command routing and replay suppression passed');
        const dm = '15550000009@s.whatsapp.net', group = '100001@g.us';
        const command = (remoteJid, id, text, fromMe = true) => ({
            key: { remoteJid, id, fromMe, ...(remoteJid === group ? {participant:self} : {}) },
            messageTimestamp: Math.floor(Date.now()/1000),
            message: { extendedTextMessage: { text } }
        });
        const deliver = (messages, type='notify') => upsert({ type, messages });
        replies.length = 0;
        await deliver([command(dm,'dm','.ping'), command(group,'group','.menu'),
            command(dm,'denied','.ping',false), command(group,'denied2','.mode public',false)]);
        assert.deepEqual(replies.map(r=>r.to).sort(), [dm,group].sort());
        await deliver([null, {}, command(group,'fresh','.ping')], 'append');
        assert.equal(replies.length, 3, 'bad history items must not drop a valid owner command');
        const replay = command(group, 'fresh', '.ping');
        replay.key.participant = '15550000001@s.whatsapp.net';
        await deliver([replay]);
        assert.equal(replies.length, 3, 'participant address changes must not repeat owner commands');
        const old = command(group, 'old', '.ping');
        old.messageTimestamp -= 180;
        await deliver([old], 'append');
        assert.equal(replies.length, 3);
        await account.receive({type:'SETTINGS', settings:{mode:'public',commandPrefix:'!'}});
        await deliver([command(dm,'public','!ping',false),command(group,'public2','.flip',false),
            command(group,'secret','!settings',false),command(dm,'secret2','!vv',false)]);
        assert.deepEqual(replies.slice(3).map(r=>r.to).sort(), [dm,group].sort());
        await account.receive({type:'SETTINGS', settings:{mode:'self',commandPrefix:'.'}});
        console.log('Owner and public command routing, batch isolation and replay checks passed');
        replies.length = 0;
        for (const [i,text] of ['.ping', '. ping', '.   PiNg', '.\u00a0ping', '.\u200bping'].entries()) {
            for (const chat of [dm, group]) {
                const msg = command(chat, 'spacing-' + i + '-' + chat, text);
                await deliver([msg], i % 2 ? 'append' : 'notify');
                await deliver([msg]);
                assert.equal(replies.length, 1, 'one reply for ' + text);
                assert.equal(replies[0].to, chat);
                assert.match(replies[0].text, /𝗣𝗢𝗡𝗚/);
                replies.length = 0;
            }
        }
        await account.receive({type:'SETTINGS', settings:{mode:'public',commandPrefix:'##'}});
        await deliver([command(group,'public-spaced','. ping',false),command(dm,'custom-spaced','## ping',false)]);
        assert.deepEqual(replies.map(r=>r.to).sort(),[dm,group].sort());
        await account.receive({type:'SETTINGS', settings:{mode:'self',commandPrefix:'.'}});
        replies.length = 0;
        console.log('Compact and spaced ping commands reply once in direct chats and groups');
        const backlog = Array.from({ length: 105 }, (_, i) => command(dm, 'other'+i, 'ordinary message'));
        await deliver([command(group,'before-backfill','.ping'), ...backlog], 'append');
        assert.deepEqual(replies.map(r=>r.to), [group]);
        replies.length = 0;
        blockedChat = dm;
        const slow = deliver([command(dm,'slow','.menu'), command(group,'fast','.flip')]);
        const same = deliver([command(dm,'next','.flip')]);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(replies.map(r=>r.to), [group], 'another chat must not wait for a slow reply');
        releaseChat();
        await Promise.all([slow, same]);
        assert.deepEqual(replies.map(r=>r.to), [group,dm,dm]);
        assert.match(replies[1].text, /ping/);
        console.log('Backfill, cross-chat concurrency and in-chat ordering passed');
        const attempts = ['15550000002','15550000002','15550000003','15550000004'].map((num,i) =>
            upsert({ type:'notify', messages:[{
                key:{id:String(i), remoteJid:num+'@s.whatsapp.net', fromMe:false},
                message:{ audioMessage:{ptt:true, directPath:'/audio'+i, mediaKey:key} }
            }]}));
        await new Promise(resolve => setImmediate(resolve));
        release();
        await Promise.all(attempts);
        assert.deepEqual(downloads, ['/audio0','/audio2']);
        replies.length = 0;
        await account.receive({type:'SETTINGS',settings:{groupChatAI:true, botInstructions:'Name: Ama. Use friendly language.'}});
        const typo = command(group, 'bad-mention', '@90006 .What is your name?', false);
        typo.message.extendedTextMessage.contextInfo = {mentionedJid:['90006@lid']};
        await deliver([command(dm,'bad-owner','.notacommand'), command(dm,'bad-spaced','. notacommand'),
            command(dm,'broken','.What is your name?',false), command(dm,'malformed','.? What is your name?',false),
            command(group,'invalid-args','.ping too many'), typo]);
        assert.equal(replies.length,0,'invalid commands must not trigger command replies or ChatAI');
        const closing = command(group,'close-mention','@90006 Okay 👍',false);
        closing.message.extendedTextMessage.contextInfo = {mentionedJid:['90006@lid']};
        await deliver([command(dm,'short','no',false),command(dm,'okay','OK!',false),closing]);
        assert.equal(replies.length,0);
        const pendingName = deliver([command(dm,'pending-name','What is your name?',false)]);
        await new Promise(resolve => setImmediate(resolve));
        await deliver([command(dm,'finish','kk',false)]);
        await pendingName;
        assert.equal(replies.length,0,'a closing acknowledgement stops a pending reply');
        const incoming = command(dm,'name','What is your name?',false);
        incoming.pushName = 'Someone Else';
        const tag = command(group,'mention','@90006 What is your name?',false);
        tag.message.extendedTextMessage.contextInfo = {mentionedJid:['90006@lid']};
        await deliver([incoming,tag], 'append');
        assert.equal(replies.length,0);
        await deliver([incoming,tag,command(group,'unrelated','What is your name?',false)]);
        assert.deepEqual(replies,[{to:dm,text:'My name is Ama.'},{to:group,text:'My name is Ama.'}]);
        await deliver([incoming,tag]);
        assert.equal(replies.length,2);
        await account.receive({type:'SETTINGS',settings:{botInstructions:''}});
        await deliver([command('15550000007@s.whatsapp.net','profile','Who are you?',false)]);
        assert.equal(replies.at(-1).text,'My name is Owner Profile.');
        console.log('ChatAI worker identity, group mentions, history and duplicate checks passed');
        await ev.listeners('connection.update')[0]({connection:'close',lastDisconnect:{error:{output:{statusCode:428}}}});
        await assert.rejects(keyStore.set({}), /socket has stopped/);
        await new Promise(resolve => setTimeout(resolve,300));
        assert.equal(reports.at(-1).disconnectCode,428);
        assert.equal(reports.at(-1).reconnects,1);
        assert.ok(reports.at(-1).received > 0 && reports.at(-1).ignored > 0);
        console.log('Exact call identities and voice download limits passed');
    } finally {
        releaseChat();
        release();
        await account.stop();
        fs.rmSync(dir, {recursive:true,force:true});
    }
}
run().catch(err => { console.error(err); process.exitCode = 1; });
