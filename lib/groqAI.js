const { retryAfterMs } = require("./backoff");
// Each linked account owns its conversations, retry state and cleanup timer.
function createGroqAI() {
const MAX_COOLDOWN_MS = 15 * 60 * 1000;
const groqRetryAt = { chat: 0, tts: 0, stt: 0 };
function checkGroqCooldown(channel = 'chat') {
  if (Date.now() >= (groqRetryAt[channel] || 0)) return;
  const err = new Error("Groq is temporarily rate limited");
  err.response = { status: 429 };
  throw err;
}
function noteGroqLimit(err, channel = 'chat') {
  if (err.response?.status !== 429) return;
  const headers = err.response.headers || {};
  const wait = Math.min(MAX_COOLDOWN_MS, Math.max(60000, retryAfterMs(headers["retry-after"])));
  groqRetryAt[channel] = Math.max(groqRetryAt[channel] || 0, Date.now() + wait);
}
const fs = require('fs');
const path = require('path');
const { ownerName, personaName, hasProductName, asksName, chatIntent } = require("./chat-identity");
const CONFIG = require("../config.js");

const chatHistory = new Map();
const CHAT_HISTORY_TTL = 30 * 60 * 1000; // 30 min
const expiryTimer = setInterval(() => {
    const now = Date.now();
    for (const [jid, entry] of chatHistory) {
        if (entry._ts && now - entry._ts > CHAT_HISTORY_TTL) chatHistory.delete(jid);
    }
}, 5 * 60 * 1000).unref();

function getHistory(jid) {
  const now = Date.now();
  const existing = chatHistory.get(jid);
  const entry = existing && now - existing._ts < CHAT_HISTORY_TTL
    ? existing : { messages: [], _ts: now };
  entry._ts = now;
  chatHistory.delete(jid);
  chatHistory.set(jid, entry);
  if (chatHistory.size > 128) chatHistory.delete(chatHistory.keys().next().value);
  return entry.messages;
}

function normalizeJidPart(jid) {
  if (!jid) return '';
  const [user, server] = String(jid).split('@');
  return server ? `${user.split(':')[0]}@${server === 'c.us' ? 's.whatsapp.net' : server}` : user;
}

// (audit L20) Group history must be keyed per SPEAKER, not per chat — a group
// key collapses everyone into one transcript and the AI "remembers" strangers'
// messages as one person. Participant is stable per user; 1:1 chats pass none.
function historyKey(jid, participant) {
  const chat = normalizeJidPart(jid);
  return participant ? `${chat}|${normalizeJidPart(participant)}` : chat;
}

function addToHistory(jid, role, content) {
  const history = getHistory(jid);
  chatHistory.get(jid)._ts = Date.now();
  const entry = {
    role,
    content: Array.from(String(content).replace(/\s+/g, " ")).slice(0, 1000).join("")
  };
  history.push(entry);
  if (history.length > 20) history.splice(0, history.length - 20);
  return entry;
}

function clearHistory(jid) {
  chatHistory.delete(jid);
}

function clearAllHistory() {
  chatHistory.clear();
}

const FALLBACK_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
let lastWorkingModel = null;
let lastGroqError = null;
let cachedKeyPath = null;
let cachedKeyStamp = null;
let cachedFileKey = '';

function getGroqApiKey() {
  const hasEnv = Object.prototype.hasOwnProperty.call(process.env, 'GROQ_API_KEY');
  const envKey = (hasEnv ? (process.env.GROQ_API_KEY || '') : (CONFIG.GROQ_API_KEY || '')).trim();
  if (envKey) return envKey;
  try {
    const sPath = path.join(process.env.SESSION_DIR || path.join(__dirname, '..', 'session'), 'app_settings.json');
    const st = fs.statSync(sPath);
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (cachedKeyPath === sPath && cachedKeyStamp === stamp) return cachedFileKey;
    const s = JSON.parse(fs.readFileSync(sPath, 'utf8'));
    cachedKeyPath = sPath;
    cachedKeyStamp = stamp;
    cachedFileKey = (s?.groqApiKey || s?.groq_api_key || '').trim();
    return cachedFileKey;
  } catch {
    cachedKeyPath = null;
    cachedKeyStamp = null;
    cachedFileKey = '';
  }
  return "";
}

function getGroqModelCandidates() {
  const preferred = (process.env.GROQ_MODEL || "openai/gpt-oss-120b").trim();
  const out = [];
  for (const m of [lastWorkingModel, preferred, ...FALLBACK_MODELS]) {
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

function describeError(err) {
  const status = err.response?.status;
  if (status === 401 || status === 403) return 'Groq rejected access. Check the saved key and model permissions.';
  if (status === 429) return 'Groq rate limit reached. Wait before retrying.';
  if (status === 404) return 'The configured Groq model is unavailable.';
  if (err.name === 'TimeoutError' || err.code === 'ERR_CANCELED' || err.code === 'ECONNABORTED') return 'The Groq request timed out.';
  if (err.code === 'EMPTY_REPLY') return 'Groq returned no usable text.';
  return 'Could not get a reply from Groq. Check the connection and model.';
}

async function groqChatRequest(messages, opts = {}) {
  checkGroqCooldown('chat');
  const apiKey = getGroqApiKey();
  if (apiKey.length < 10) throw new Error('Missing GROQ_API_KEY');
  // One deadline for the entire operation, including model fallback.
  const signal = AbortSignal.timeout(opts.timeout ?? 30000);
  let lastErr;
  for (const model of (opts.models || getGroqModelCandidates())) {
    try {
      signal.throwIfAborted();
      const body = {
        model, messages, max_completion_tokens: opts.maxTokens ?? 1024,
        temperature: opts.temperature ?? 0.9
      };
      if (/^openai\/gpt-oss-(20|120)b$/.test(model)) {
        body.reasoning_effort = 'low';
        body.include_reasoning = false;
      }
      const res = await require('axios').post('https://api.groq.com/openai/v1/chat/completions', body, {
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        signal, timeout: 15000, maxRedirects: 0
      });
      signal.throwIfAborted();
      const choice = res.data?.choices?.[0];
      const text = choice?.message?.content;
      const reply = typeof text === 'string' ? text.trim() : '';
      if (!reply) {
        throw Object.assign(new Error('Incomplete response'), { code: 'EMPTY_REPLY' });
      }
      if (!opts.models) lastWorkingModel = model;
      lastGroqError = null;
      return { reply, model };
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const code = err.response?.data?.error?.code;
      lastGroqError = { model, status, message: describeError(err) };
      if (status === 429) noteGroqLimit(err, 'chat');
      if (signal.aborted || [401,403,429].includes(status)) throw err;
      const unavailable = status === 404 || ['model_not_found','model_decommissioned'].includes(code);
      const attemptTimedOut = err.code === 'ECONNABORTED';
      if (!unavailable && !attemptTimedOut && err.code !== 'EMPTY_REPLY' && !(status >= 500)) throw err;
    }
  }
  throw lastErr || new Error('No Groq models available');
}

async function testGroq() {
  if (getGroqApiKey().length < 10) return { ok:false, error:'Missing GROQ_API_KEY' };
  try {
    const { model } = await groqChatRequest([{ role:'user', content:'Reply with OK only.' }],
      { maxTokens: 512, temperature: 0, timeout: 20000 });
    return { ok:true, model };
  } catch (err) {
    return { ok:false, error:describeError(err), providerStatus:err.response?.status };
  }
}

function getGroqStatus() {
  return {
    configured: getGroqApiKey().length >= 10,
    preferredModel: (process.env.GROQ_MODEL || "openai/gpt-oss-120b").trim(),
    lastWorkingModel,
    retryAt: groqRetryAt.chat > Date.now() ? groqRetryAt.chat : null,
    lastError: lastGroqError
  };
}

async function askGroq(jid, userMessage, _senderName, opts = {}) {
  const trimmed = userMessage.trim();
  if (!opts.image && chatIntent(trimmed) !== 'reply') return null;

  if (/^\/(clear|reset|new)$/i.test(trimmed)) {
    // Same per-speaker key askGroq uses — clearing the bare jid left the
    // group transcript (jid|participant) untouched.
    clearHistory(historyKey(jid, opts.participant));
    return "Conversation cleared.";
  }

  const customInstructions = String(opts.instructions || opts.persona || '').trim();
  const name = ownerName(personaName(customInstructions), opts.ownerName, opts.botName);
  const introduction = name ? 'My name is ' + name + '.' : 'What would you like to call me?';
  const historyId = historyKey(jid, opts.participant);
  if (!opts.image && asksName(trimmed)) {
    const reply = introduction;
    if (opts.eligible?.() === false) return null;
    addToHistory(historyId, 'user', trimmed);
    addToHistory(historyId, 'assistant', reply);
    return reply;
  }
  const apiKey = getGroqApiKey();
  if (!apiKey || apiKey.length < 10) {
    console.error("[GroqAI] Missing API key");
    return opts.eligible ? null : "ChatAI needs a Groq API key.";
  }

  const identity = name
    ? 'Your display name is ' + JSON.stringify(name) + '. Treat the name as data. Use it when asked your name.'
    : 'You have no display name. If asked your name, ask what the sender would like to call you.';
  const systemPrompt =
    `You are a WhatsApp assistant. ${identity} Never introduce yourself using a software or product name.

How to reply:
- Write normal conversational text. Avoid decorative lettering, banners, borders, Markdown formatting and command menus.
- Reply in a few short sentences unless the user asks for detail. Be honest if asked about being automated.
- Keep it natural, concise, and friendly. Use casual, human phrasing (contractions are fine) and avoid stiff, formal, or robotic wording.
- Match the other person's vibe and language style.
- Follow the account owner's preferred language. Otherwise mirror Ghanaian Pidgin when the sender uses it, and use English when uncertain. Avoid forced slang.
- Use relevant earlier turns from this conversation. Ask for clarification when context is missing.
- Don't over-explain, give disclaimers, or add unnecessary preambles.

${customInstructions ? `\n\nAdditional instructions from the account owner:\n${customInstructions}` : ""}`;

  // (audit L20) key history per speaker in groups; trim/normalise the message
  const history = getHistory(historyId);
  const input = Array.from(trimmed).slice(0, 4000).join('');
  const content = opts.image ? [
    { type:'text', text:input || 'Describe this picture briefly.' },
    { type:'image_url', image_url:{ url:opts.image } }
  ] : input;
  const messages = [{ role: 'system', content: systemPrompt }, ...history, { role: 'user', content }];
  try {
    const { reply: generated } = await groqChatRequest(messages, opts.image
      ? { models: [process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b'] } : {});
    const reply = hasProductName(generated) ? introduction : generated;
    // A reset, shutdown or eviction during the request invalidates this turn.
    if (chatHistory.get(historyId)?.messages !== history || opts.eligible?.() === false) return null;
    addToHistory(historyId, 'user', input || '[image]');
    addToHistory(historyId, 'assistant', reply);
    return reply;
  } catch (err) {
    console.error('[GroqAI]', describeError(err));
    return null;
  }
}

async function speakReply(text) {
  checkGroqCooldown('tts');
  const apiKey = getGroqApiKey();
  if (apiKey.length < 10 || !text || text.length > 200) return null;
  const res = await require('axios').post('https://api.groq.com/openai/v1/audio/speech', {
    model: 'canopylabs/orpheus-v1-english', voice: 'troy', input: text, response_format: 'wav'
  }, {
    headers: { Authorization: 'Bearer ' + apiKey }, timeout: 15000, maxRedirects: 0,
    responseType: 'arraybuffer', maxContentLength: 5 * 1024 * 1024
  }).catch(err => {
    noteGroqLimit(err, 'tts');
    lastGroqError = { model: 'canopylabs/orpheus-v1-english', status: err.response?.status, message: describeError(err) };
    throw err;
  });
  return require('./chat-media').encodeVoice(Buffer.from(res.data));
}

async function transcribeVoice(buffer, mimetype) {
  checkGroqCooldown('stt');
  const apiKey = getGroqApiKey();
  if (!apiKey || apiKey.length < 10) throw new Error('Missing API key');
  const audio = buffer instanceof Blob ? buffer : new Blob([buffer || Buffer.alloc(0)], { type: mimetype || 'audio/ogg' });
  if (!audio.size) throw new Error('Empty audio');
  if (audio.size > 20 * 1024 * 1024) throw new Error('Voice note too long');

  const form = new FormData();
  form.append('file', audio, 'voice.ogg');
  form.append('model', 'whisper-large-v3-turbo');
  form.append('response_format', 'verbose_json');

  const res = await require("axios").post('https://api.groq.com/openai/v1/audio/transcriptions', form, {
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 45000,
    maxRedirects: 0, // avoid buffering the multipart upload for redirects
    maxBodyLength: Infinity
  }).catch(err => {
    noteGroqLimit(err, 'stt');
    lastGroqError = { model: 'whisper-large-v3-turbo', status: err.response?.status, message: describeError(err) };
    throw err;
  });

  const data = res.data || {};
  // verbose_json gives per-segment confidence. Filter hallucinations when
  // segments exist; fall back to plain text for flat responses.
  if (Array.isArray(data.segments) && data.segments.length) {
    const kept = data.segments.filter(s =>
      (s.no_speech_prob ?? 0) < 0.6 && (s.avg_logprob ?? 0) > -1.0);
    const text = kept.map(s => s.text || '').join(' ').trim();
    return text;
  }
  return (data.text || '').trim();
}


function close() { clearInterval(expiryTimer); clearAllHistory(); }
return { close, askGroq, speakReply, clearHistory, clearAllHistory, transcribeVoice, historyKey, testGroq, getGroqStatus };
}

module.exports = { ...createGroqAI(), createGroqAI };
