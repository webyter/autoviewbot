'use strict';
const assert = require('node:assert/strict');
const { commandContent, parseCommand, validPrefix, parseEmojis, commandDeduper, GROUP_COMMANDS } = require('../lib/command-parser');
const groupCommand = require('../lib/group-commands');
(async () => {
    assert.equal(parseCommand(' ##  PiNg ', '##').cmd, 'ping');
    assert.equal(parseCommand(' . menu ', '##').cmd, 'menu');
    for (const prefix of ['.', '!!']) {
        for (const text of ['.ping', '. ping', ' .  PiNg ', '.\u00a0ping', '\u200e.\u200bping\u200f']) {
            assert.equal(parseCommand(text, prefix).cmd,'ping');
        }
    }
    assert.equal(parseCommand('. persona Name: Ama 👩‍💻').parts.at(-1), '👩‍💻');
    assert.equal(parseCommand('ping', '.'), null);
    assert.equal(parseCommand(' . ', '.'), null);
    assert.equal(parseCommand('...'), null);
    assert.equal(parseCommand('.5'), null);
    assert.equal(parseCommand('.8ball what now?').cmd, '8ball');
    const contextInfo = { participant: '15550000002@s.whatsapp.net' };
    for (const type of ['imageMessage', 'videoMessage', 'documentMessage']) {
        assert.deepEqual(commandContent({ [type]: { caption: ' .kick ', contextInfo } }),
            { text: '.kick', context: contextInfo });
    }
    assert.deepEqual(commandContent(null), { text: '', context: {} });
    assert.equal(validPrefix('##'), true);
    assert.equal(validPrefix('abc'), false);
    assert.deepEqual(parseEmojis('❤️ 🔥 ❤️'), ['❤️','🔥']);
    assert.equal(parseEmojis('hello'), null);
    const accept = commandDeduper(100, 2);
    const key = { id: 'one', remoteJid: 'group@g.us', participant: '123@s.whatsapp.net' };
    assert.equal(accept(key, 1000), true);
    assert.equal(accept(key, 1001), false);
    assert.equal(accept(key, 1100), true);
    const owner = '15550000001@s.whatsapp.net', target = '15550000002@s.whatsapp.net', jid = 'test@g.us';
    const calls = [], replies = [];
    let result = [{ status: '200' }];
    const roster = [{id:owner,admin:'admin'}, {id:target}];
    const sock = {
        user:{id:owner},
        groupMetadata: async () => ({ participants:roster, subject:'Test' }),
        groupParticipantsUpdate: async (...args) => { calls.push(args); return result; }
    };
    const run = (cmd, parts=[], fromMe=true, enabled=true, context={}) => groupCommand({
        sock, jid, m:{key:{fromMe,participant:fromMe ? owner : target},message:{extendedTextMessage:{contextInfo:context}}}, cmd, parts, prefix:'.', enabled,
        normalize:j=>j.replace(/:\d+@/,'@'), reply:async text=>replies.push(text)
    });
    assert.equal(GROUP_COMMANDS.size, 20);
    await run('kick',['15550000002'],false);
    assert.equal(calls.length,0);
    await run('kick',['15550000002'],true,false);
    assert.equal(calls.length,0);
    await run('kick',['15550000002']);
    assert.deepEqual(calls[0],[jid,[target],'remove']);
    result = [{status:403}];
    await run('promote',['15550000002']);
    assert.match(replies.at(-1),/did not confirm/);
    await run('kick',['1234567']);
    assert.equal(calls.length,2);
    await run('ephemeral',['constructor']);
    assert.match(replies.at(-1),/Usage/);
    await run('leave');
    assert.match(replies.at(-1),/confirm/);
    const third = {id:'456789@lid',phoneNumber:'15550000003@s.whatsapp.net'};
    roster.push(third);
    result = [{status:'200'}];
    const quoted = {participant:target};
    await run('kick',['+1','555','000','0003'],true,true,quoted);
    assert.deepEqual(calls.at(-1),[jid,[third.id],'remove']);
    await run('kick',['invalid'],true,true,quoted);
    await run('kick',[],true,true,{mentionedJid:[target,third.id]});
    await run('add',['15550000003']);
    assert.equal(calls.length,3);
    await run('promote',[],true,true,quoted);
    assert.deepEqual(calls.at(-1),[jid,[target],'promote']);
    await run('add',['+1','555','000','0004'],true,true,quoted);
    assert.deepEqual(calls.at(-1),[jid,['15550000004@s.whatsapp.net'],'add']);
    roster[0].admin = null;
    await run('kick',['15550000002']);
    assert.equal(calls.length,5);
    assert.match(replies.at(-1),/administrator/);
    roster[0].admin = 'admin';
    const announcements = [];
    sock.sendMessage = async (to, payload) => announcements.push({to, payload});
    await run('tagall',['Hello','everyone']);
    assert.deepEqual(announcements, [{to:jid,payload:{text:'Group announcement: Hello everyone',mentions:[target,third.id]}}]);
    await run('hidetag',['Again']);
    assert.match(replies.at(-1),/wait/);
    assert.equal(announcements.length,1);
    console.log('Command parser, permissions and dispatch checks passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
