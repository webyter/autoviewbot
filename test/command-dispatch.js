'use strict';
const assert = require('node:assert/strict');
const { parseCommand, validPrefix, parseEmojis, commandDeduper, GROUP_COMMANDS } = require('../lib/command-parser');
const groupCommand = require('../lib/group-commands');
(async () => {
    assert.equal(parseCommand(' ##  PiNg ', '##').cmd, 'ping');
    assert.equal(parseCommand(' . menu ', '##').cmd, 'menu');
    assert.equal(parseCommand('ping', '.'), null);
    assert.equal(parseCommand(' . ', '.'), null);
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
    const run = (cmd, parts=[], fromMe=true, enabled=true) => groupCommand({
        sock, jid, m:{key:{fromMe,participant:fromMe ? owner : target}}, cmd, parts, prefix:'.', enabled,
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
    console.log('Command parser, permissions and dispatch checks passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
