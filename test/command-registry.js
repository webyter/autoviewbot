'use strict';

const assert = require('node:assert/strict');
const { entries, lookup, allowed, renderMenu } = require('../lib/command-registry');
const { accessMode } = require('../lib/command-access');
const { createActivity } = require('../lib/command-activity');
const { parseCommand } = require('../lib/command-parser');
const makeHandler = require('../commands');

async function checkCommands() {
    const owner = '15550000001@s.whatsapp.net';
    const contact = '15550000002@s.whatsapp.net';
    const actor = { isOwner: true, mode: 'self' };
    const menu = renderMenu(actor, '##');
    const publicMenu = renderMenu({ mode:'public' }, '.');
    assert.doesNotMatch(publicMenu, /\.admin|\.settings|\.mode|\.kick|\.vv\b/);
    const listed = { listedAdmin:true, mode:'private' };
    assert.doesNotMatch(renderMenu(listed, '.'), /\.admin\b|\.leave|\.mode|\.prefix/);
    const guide = renderMenu(actor, '##', true);
    assert.match(menu, /Prefix `##`/);
    assert.match(menu, /##commandprefix/);
    assert.match(menu, /`##roll` \[2d20\]/);
    assert.match(guide, /twenty-sided dice/);
    assert.doesNotMatch(renderMenu({mode:'public'}, '.', true), /\.admin|\.settings|\.kick|\.vv\b/);
    assert.equal(renderMenu(listed, '.', true, 'admin'), renderMenu(listed, '.', true, 'unknown'));
    assert.equal(renderMenu(actor, '##', true, '##VN'), renderMenu(actor, '##', true, '.voicenotes'));
    assert.equal(require('../lib/command-style').finishCard(menu), menu);
    const rows = menu.split('\n').filter(line => line.includes('› '));
    assert.equal(rows.length, entries.length);
    for (const [i,entry] of entries.entries()) {
        assert.ok(rows[i].startsWith('│  › `##' + entry.name + '`'));
        assert.ok(guide.includes('`##' + entry.name + '` — ' + require('../lib/command-help')[entry.name][0]));
        const detail = renderMenu(actor, '##', true, entry.name);
        assert.ok(detail.includes('*Example*'));
        assert.ok(detail.includes('`##' + entry.name));
        for (const alias of entry.aliases) assert.equal(renderMenu(actor, '##', true, alias), detail);
    }
    const { commandContentStyle } = require('../lib/command-style');
    const attachment = {image:{url:'fixture'}, caption:'Photo', mentions:[contact]};
    const styled = commandContentStyle(attachment, 'media');
    assert.match(styled.caption, /^╭─ .*𝗠𝗘𝗗𝗜𝗔/);
    assert.equal(styled.image, attachment.image);
    assert.equal(styled.mentions, attachment.mentions);
    assert.equal(attachment.caption, 'Photo');
    for (const native of [{poll:{name:'Vote'}}, {forward:{message:{conversation:'hello'}}}, {audio:Buffer.alloc(1)}]) {
        assert.equal(commandContentStyle(native, 'media'), native);
    }
    const names = new Set();
    for (const entry of entries) {
        assert.equal(allowed(entry, actor), true);
        assert.equal(allowed(entry, {listedAdmin:true, mode:'self'}), false);
        assert.equal(allowed(entry, listed), entry.access !== 'owner');
        assert.equal(allowed(entry, {mode:'public'}), ['group','public'].includes(entry.access));
        for (const name of [entry.name, ...entry.aliases]) {
            assert(!names.has(name));
            names.add(name);
            assert.equal(lookup(parseCommand('##'+name,'##').cmd), entry);
            assert(menu.includes('##'+name));
            const replies = [];
            const sock = { user:{id:owner}, sendMessage:async (jid,body)=>replies.push({jid,body}) };
            const run = makeHandler({
                userSettings:{mode:'self', commandPrefix:'##'}, loadBaileys:async()=>({jidNormalizedUser:id=>id}),
                sendToParent(){}, getOwnerJid:()=>owner, getCurrentSocket:()=>sock,
                getStatusStore:()=>new Map(), getMsgStore:()=>new Map(),
                clearHistory(){}, historyKey:id=>id
            });
            const example = require('../lib/command-help')[entry.name][1];
            const text = '##'+name + (example ? ' ' + example : '');
            const contextInfo = { mentionedJid: [contact], stanzaId:'quoted' };
            await run(sock,text,{key:{id:name,fromMe:true,remoteJid:contact},message:{extendedTextMessage:{text,contextInfo}}},contact);
            assert.ok(replies.length, name + ' should provide a reply or usage');
            for (const {body} of replies) {
                const text = body.text ?? body.caption;
                if (text) assert.match(text, /^╭─ .*\n│\n[\s\S]+\n╰─+ ✦$/, name);
            }
            if (entry.privateReply) assert.equal(replies[0].jid,owner);
        }
    }
    const sent = [];
    const sock = {
        user:{ id:owner, lid:'123:4@lid' },
        sendMessage:async (to,body,options) => sent.push({to,body,options})
    };
    const handler = makeHandler({
        userSettings:{mode:'self'}, getOwnerJid:()=>owner,
        loadBaileys:async()=>({jidNormalizedUser:id=>id.replace(/:\d+@/,'@')})
    });
    for (const jid of ['123@lid','456@lid',contact,'123@g.us']) {
        for (const text of ['.menu','.help','.help roll','.help .vn','.ping','.flip','.roll','.help vv']) {
            const m = {key:{fromMe:true,remoteJid:jid,id:text},message:{conversation:text}};
            await handler(sock,text,m,jid);
            assert.equal(sent.length,1);
            const result = sent.pop();
            const self = jid === '123@lid';
            assert.equal(result.to, self ? owner : jid);
            assert.equal(result.options?.quoted, self ? undefined : m);
            assert.doesNotMatch(result.body.text, /autoviewer/i);
            assert.match(result.body.text, /^╭─ .*\n│\n[\s\S]+\n╰─+ ✦$/);
            assert.equal(result.body.text.split('╰').length, 2);
            if (text === '.ping') assert.match(result.body.text, /⚡ 𝗣𝗢𝗡𝗚/);
            if (text === '.menu') {
                assert.match(result.body.text, /⚙️ \*𝗚𝗲𝗻𝗲𝗿𝗮𝗹\*/);
                assert.match(result.body.text, /`\.ping`/);
                assert.match(result.body.text, /`\.settings` · `\.setting`/);
                assert.doesNotMatch(result.body.text, /twenty-sided dice/);
            }
            if (text === '.help') assert.match(result.body.text, /twenty-sided dice/);
            if (text === '.help roll') assert.match(result.body.text, /`\.roll 2d20`/);
            if (text === '.help .vn') assert.match(result.body.text, /voice notes to Groq/);
            if (text === '.help vv') assert.match(result.body.text, /view-once media/);
        }
    }
    assert.equal(accessMode({mode:'self',admins:['15550000001']}),'private');
    assert.equal(accessMode({mode:'self',admins:['15550000001'],modeVersion:2}),'self');
    assert.equal(accessMode({mode:'unknown',admins:['15550000001']}),'self');
    console.log(names.size + ' commands and aliases checked with owner, admin and public menus');
}

async function checkActivity() {
    const activity = createActivity(() => {});
    const lib = { generateMessageIDV2: () => 'secret-id' };
    const receipt = (status,fromMe=true) => activity.receiptsUpdated([{ key:{id:'secret-id',fromMe}, update:{status} }]);
    const socket = { sendMessage: async (_, content, options) => {
        assert.equal(options.messageId,'secret-id');
        receipt(2,false);
        receipt(1);
        assert.equal(activity.snapshot().acknowledged, 0);
        receipt(2);
    }};
    activity.received();
    await activity.run(socket,lib,tracked => tracked.sendMessage('secret-chat',{text:'secret-body'}));
    receipt(3);
    receipt(4);
    activity.received();
    await activity.run(socket,lib,async () => false);
    activity.received();
    await assert.rejects(activity.run({sendMessage:async()=>{ throw Error('offline'); }},lib,
        tracked => tracked.sendMessage('secret-chat',{})), /offline/);
    activity.received();
    await activity.run(socket,lib,async (_,fail)=>{fail();fail();});
    activity.retry(428,2000);
    const now = activity.snapshot();
    assert.deepEqual([now.received,now.processed,now.ignored,now.failed,now.acknowledged,now.submitted], [4,1,1,2,1,1]);
    assert.equal(now.nextRetryAt-now.lastDisconnectAt,2000);
    assert.equal(now.disconnectCode,428);
    assert.doesNotMatch(JSON.stringify(now), /secret/);
    activity.connected();
    assert.equal(activity.snapshot().nextRetryAt,0);
    activity.close();
    console.log('Command failure, receipt ordering, deduplication and retry telemetry passed');
}
checkCommands().then(checkActivity).catch(err => {console.error(err);process.exitCode = 1;});
