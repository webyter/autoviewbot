'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');
const { personaName, ownerName, groupPrompt, hasProductName, chatIntent } = require('../lib/chat-identity');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-chat-test-'));
process.env.CONFIG_ENV_FILES = path.join(dir,'none');
process.env.SESSION_DIR = dir;
process.env.GROQ_API_KEY = 'offline-test-key';
process.env.GROQ_MODEL = 'openai/gpt-oss-120b';
const {createGroqAI} = require('../lib/groqAI');
const ai = createGroqAI();
const original = axios.post;
const completion = text => ({data:{choices:[{message:{content:text}}]}});

async function run() {
    let calls = 0;
    axios.post = async () => { calls++; throw Error('unexpected network request'); };
    for (const [prompt, expected] of [
        ['Name: Ama Mensah. Be concise.', 'Ama Mensah'],
        ['Your name is Kwame and you like music.', 'Kwame'],
        ['You are Akosua, a friendly tutor.', 'Akosua'],
        ["I'm Kofi. Reply casually.", 'Kofi'],
        ['My name is María-José.', 'María-José'],
        ['You are the real human owner.', ''],
        ['Name: AutoViewer.', ''],
        ['Name: 15550000000.', '']
    ]) assert.equal(personaName(prompt),expected);
    assert.equal(ownerName('WhatsApp User','15550000001@s.whatsapp.net','+15550000001'), '');
    assert.equal(hasProductName('𝗔𝘂𝘁𝗼 𝗩𝗶𝗲𝘄𝗲𝗿'), true);
    for (const question of ["What's your name?", 'Who are you?', 'Wetin be your name?', 'Tell me your name']) {
        assert.equal(await ai.askGroq('direct',question,'Contact',{ ownerName:'Profile',instructions:'Name: Ama. Speak casually.' }), 'My name is Ama.');
    }
    assert.equal(await ai.askGroq('direct','Your name?','Contact',{ownerName:'Profile'}),'My name is Profile.');
    assert.equal(await ai.askGroq('direct','Your name?','Contact',{ownerName:'AutoViewer'}),'What would you like to call me?');
    assert.equal(calls,0);
    const me = {id:'123:2@s.whatsapp.net',lid:'456@lid'};
    const norm = id => id.replace(/:\d+@/,'@');
    assert.equal(groupPrompt('@456, what is your name?',{mentionedJid:['456@lid']},me,{},norm),'what is your name?');
    assert.equal(groupPrompt('123 hello',{},me,{},norm),null);
    assert.equal(groupPrompt('@123 hello',{mentionedJid:['123@lid']},me,{},norm),null);

    for (const text of ['ok', 'OK!', '  okay  ', 'kk', 'K', 'Okay 👍🏽', 'okayy.', 'NO', 'yo?', 'Éh', 'ＯＫ']) {
        assert.equal(await ai.askGroq('direct',text,'Sender'),null,text);
    }
    assert.equal(calls,0,'short responses must not call Groq');
    for (const text of ['Hi!', 'hi 👋', 'HI', 'okay, where are we meeting?', 'Is it ok?', 'Go ahead']) {
        assert.equal(chatIntent(text),'reply',text);
    }
    axios.post = async (_,body) => {
        assert.equal(body.messages.length,2);
        return completion('Hey there!');
    };
    assert.equal(await ai.askGroq('greeting','Hi!','Sender'),'Hey there!');
    let signal;
    axios.post = async (_,body,opts) => {
        calls++;
        if (calls === 1) {
            assert.equal(body.reasoning_effort,'low');
            assert.ok(body.max_completion_tokens >= 512);
            assert.ok(body.messages[0].content.includes('Ama'));
            assert.match(body.messages[0].content, /normal conversational text/);
            assert.ok(!body.messages[0].content.includes('Contact'));
            signal = opts.signal;
            return completion('');
        }
        assert.equal(signal, opts.signal);
        return completion('I am AutoViewer.');
    };
    assert.equal(await ai.askGroq('chat','Hello','Contact',{instructions:'Name: Ama.'}), 'My name is Ama.');
    assert.equal(calls,2);
    let resolve;
    axios.post = () => new Promise(done => {resolve=done;});
    const pending = ai.askGroq('chat','Hello again','Contact');
    ai.clearHistory('chat');
    resolve(completion('late'));
    assert.equal(await pending,null);
    axios.post = async (_,body) => {
        assert.equal(body.messages.length,2);
        return completion('Hello!');
    };
    assert.equal(await ai.askGroq('chat','Fresh','Contact'),'Hello!');
    const { ordinaryMedia, imageData, encodeVoice } = require('../lib/chat-media');
    const photo = { imageMessage: { directPath:'/fixture', mediaKey:Buffer.alloc(32) } };
    assert.equal(ordinaryMedia({ ephemeralMessage:{message:photo} }, 'imageMessage'), true);
    assert.equal(ordinaryMedia({ viewOnceMessageV2:{message:photo} }, 'imageMessage'), false);
    assert.equal(ordinaryMedia({ imageMessage:{viewOnce:true} }, 'imageMessage'), false);
    const image = await imageData({}, {
        downloadContentFromMessage: async () => require('node:stream').Readable.from([Buffer.from('89504e470d0a1a0a','hex')])
    }, {key:{id:'photo'},message:photo});
    assert.match(image, /^data:image\/png;base64,/);
    axios.post = async (_,body) => {
        assert.equal(body.messages.at(-1).content[1].image_url.url, image);
        return completion('A photo');
    };
    assert.equal(await ai.askGroq('photo','Describe','Contact',{image}), 'A photo');
    axios.post = async (_,body) => {
        assert.ok(!JSON.stringify(body).includes(image));
        return completion('Sure');
    };
    assert.equal(await ai.askGroq('photo','More','Contact'), 'Sure');
    assert.equal(await ai.speakReply('x'.repeat(201)), null);
    await assert.rejects(encodeVoice(Buffer.from('invalid')), /Invalid audio/);
    if (process.env.FFMPEG_PATH) {
        const wav = require('node:child_process').execFileSync(process.env.FFMPEG_PATH,
            ['-v','error','-f','lavfi','-i','sine=frequency=440:duration=0.25','-f','wav','pipe:1']);
        axios.post = async (url,body) => {
            assert.ok(url.endsWith('/audio/speech'));
            assert.equal(body.input, 'Hello');
            return {data:wav};
        };
        assert.equal((await ai.speakReply('Hello')).subarray(0,4).toString(), 'OggS');
    }
    calls = 0;
    axios.post = async () => {
        calls++;
        throw Object.assign(Error('private-error'),{response:{status:401,data:{error:{message:'private model error'}}}});
    };
    const result = await ai.testGroq();
    assert.equal(result.ok,false);
    assert.equal(calls,1);
    assert.doesNotMatch(JSON.stringify([result,ai.getGroqStatus()]),/private|offline-test-key/);
    axios.post = async () => {
        calls++;
        throw Object.assign(Error(),{response:{status:429,headers:{'retry-after':'90'}}});
    };
    await ai.testGroq();
    await ai.testGroq();
    assert.equal(calls,2);
    assert.ok(ai.getGroqStatus().retryAt > Date.now()+80000);
    console.log('ChatAI identity, mentions, fallback, cancellation, privacy and cooldown checks passed');
}
run().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{
    axios.post=original;
    ai.close();
    fs.rmSync(dir,{recursive:true,force:true});
});
