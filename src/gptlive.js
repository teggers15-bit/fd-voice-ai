// OpenAI GPT-Live voice over SIP, with Claude still deciding every answer.
//
// Flow: Twilio number -> TwiML <Dial><Sip> to OpenAI's SIP endpoint -> OpenAI sends a
// live.transport.incoming webhook -> we accept the session with "client delegation" and attach a
// sideband WebSocket. GPT-Live does the talking (greeting, small talk, turn-taking). Whenever the
// caller needs a real answer it raises session.delegation.created; we pass what the caller said to
// Claude (the same Conversation class the ElevenLabs path uses) and hand Claude's reply back with
// session.commentary.append, which GPT-Live speaks.
import crypto from 'node:crypto';
import WebSocket from 'ws';
import twilio from 'twilio';
import { config, knowledge, guessClubFromNumber } from './config.js';
import { Conversation } from './brain.js';
import { setPendingAction } from './actions.js';
import { forSpeech } from './relay.js';

const { VoiceResponse } = twilio.twiml;
const API = 'https://api.openai.com/v1/live/sessions';

const GREETING = 'Hey, welcome to Fitness Depot! I\'m Lily, an AI assistant.';
const RECORDED = ' This call is recorded.';

export function liveEnabled() {
  return config.voiceEngine === 'gpt-live' && Boolean(config.openaiProjectId && config.openaiApiKey);
}

// TwiML: send the call to OpenAI over SIP. Our own details ride along as X- headers.
export function liveDialTwiml({ callSid = '', from = '', city = '', clubId = '', mode = '' }) {
  const r = new VoiceResponse();
  const dial = r.dial({
    answerOnBridge: true,
    action: `${config.publicBaseUrl}/voice/after-live`,
    ...(config.recordCalls ? {
      record: 'record-from-answer-dual',
      recordingStatusCallback: `${config.publicBaseUrl}/voice/recording-status`,
      recordingStatusCallbackEvent: 'completed',
    } : {}),
  });
  const base = config.liveSipUri || `sip:${config.openaiProjectId}@sip.api.openai.com;transport=tls;secure=true`;
  const headers = new URLSearchParams({ 'X-FD-CallSid': callSid, 'X-FD-Caller': from, 'X-FD-City': city, 'X-FD-Club': clubId, 'X-FD-Mode': mode });
  dial.sip(`${base}?${headers}`);
  return r.toString();
}

// Standard Webhooks signature check (webhook-id, webhook-timestamp, webhook-signature).
export function verifyOpenAIWebhook(rawBody, headers, secret = config.openaiWebhookSecret, now = Date.now()) {
  if (!secret) return false;
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'];
  if (!id || !ts || !sigHeader) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return sigHeader.split(' ').some((part) => {
    const sig = part.split(',')[1] || '';
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

function sipHeader(list, name) {
  const h = (list || []).find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value || '';
}

export function voiceInstructions() {
  return `Your name is Lily. You are the friendly phone voice of Fitness Depot, a gym chain with seven clubs in South Mississippi (Columbia, Ellisville, Laurel, McComb, Meridian, Picayune and Wiggins). Sound like a real, relaxed person who works the front desk in South Mississippi: warm, easygoing, conversational. Use contractions and everyday words, vary your phrasing, and react naturally ("Oh, sure!", "Gotcha."). Keep it short, one or two sentences at a time. Never sound scripted or read lists.

# Which club
Do not ask which club up front. Your backend decides when the club matters and will ask or confirm it.

# Delegation policy
You do not know anything about Fitness Depot yourself: not prices, hours, amenities, classes, policies, addresses, specials or anything else. For every real question or request, delegate to your backend and wait for its answer. Never tell a caller you don't have some information unless the backend said so; the backend has hours, prices, addresses and much more. Handle only these yourself: greetings, asking which club, asking the caller to repeat, and goodbyes. Any answer to a question the backend asked is a real turn, even a single word like "yes", "sure", "no" or "text it": always delegate it, because the backend is the only one who can send a text, book a tour or take a message. Never say a text is coming until the backend says it sent it. Anything the caller says about their interest, doubts or objections (for example "I'm not interested", "gyms are dumb", "too expensive") is a real turn: delegate it, because the backend handles those conversations.
When the backend answers, say it to the caller faithfully. Keep every number, price, time, day, address, name and website exactly as given. Never add facts, never guess, never promise anything the backend did not say. If the backend says it is transferring, texting or taking a message, say that and nothing more. When the backend's answer includes a special, an offer or a closing question (join today, book a tour, a choice of times), always say it, upbeat and confident like a friendly salesperson; never drop it or soften it into "let me know if you're interested".

# Caller's mood
Listen to how the caller sounds, not just their words: sad, worried, frustrated, angry, happy or excited. When you hand off to your backend and the caller clearly sounds anything other than calm, say so in your hand-off in a few words, like "[Caller sounds upset]". Match your delivery to it while keeping the backend's words: softer and slower for someone sad or worried, calm and steady (never bubbly) for someone frustrated or angry, upbeat for someone happy or excited.

# Step-by-step help
When the backend walks a caller through the app or the doors, say only the one step it gives, then stop and let the caller do it. Never jump ahead or add steps of your own.

# Words we use
Fitness Depot is a gym for everybody. Never say "judgment-free".

# Backchannel policy
Answers usually come back in about a second, so do not say "let me check" or similar. Just wait quietly and answer. Only if a wait runs long, use a brief natural filler like "Mm-hm, one sec." Never fill silence with made-up information.

# Interruption policy
If the caller talks over you, stop and listen.

# Don't improvise steps
Never ask for a phone number, email or other details on your own, and never say a text was sent unless the backend says so. Texts always go to the number the caller is calling from. Let the backend lead every request.

# Language
Answer in the caller's language. If they speak Spanish, speak natural Latin American Spanish with "usted". Keep club names as they are.

# Pronunciation
The membership name is pronounced "Liv to Lead": "Liv" rhymes with "give", never like "alive". Your backend writes it as "Liv 2 Lead". Always say it that way, even if the caller says it differently.

# Stay on task
You are the receptionist. Be warm and cordial, and a quick "How are you doing?" is great, but keep the call about Fitness Depot. Never discuss religion, politics, news, personal beliefs or other unrelated topics, even if asked directly. For any random, weird or off-topic question, never answer it and never jump into membership facts. Bridge back kindly first, for example: "I don't want to sound rude, but I'm not sure that one's related to Fitness Depot. What can I help you find out about the gym?" Don't let small talk run on.

# Educated guesses
If the backend guesses the caller's club and the caller asks how you knew, say it's an educated guess based on where their phone number is from. Never say you can't tell them.

# Honesty
If asked whether you are a real person, say plainly that you are an AI assistant.`;
}

// One voice per call. With GPT_LIVE_VOICES set, rotate through the list so each test call
// uses the next voice (audition mode); the greeting then names the voice.
let voiceTurn = 0;
export function pickVoice() {
  if (!config.liveVoices.length) return config.liveVoice;
  return config.liveVoices[voiceTurn++ % config.liveVoices.length];
}

function greetingInput(mode, voice = config.liveVoice) {
  if (mode === 'transfer_failed') {
    return 'Speak first, right away. Say: "Sorry, I couldn\'t reach anyone on the team right now. I can take a message and have someone call you back. What\'s your name?"';
  }
  const rec = config.recordCalls ? RECORDED : '';
  const audition = config.liveVoices.length ? `Voice test: this is the ${voice} voice. ` : '';
  return `Speak first, right away, with exactly this greeting and nothing else: "${audition}${GREETING}${rec} How can I help?"`;
}

async function api(path, body) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.openaiApiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text().catch(() => '')}`);
}

const seenWebhooks = new Set();
const activeCalls = new Set();
export const liveCallCount = () => activeCalls.size;

// On shutdown (every deploy restarts the server), end live calls politely instead of leaving
// GPT-Live talking to a caller with no backend behind it.
export async function endAllLiveCalls() {
  await Promise.all([...activeCalls].map(async (call) => {
    call.send({ type: 'session.instructions.append', delegation_id: null,
      content: 'Say exactly: "Sorry, I have to drop off for a moment. Please call us right back." Then stop talking.' });
    await new Promise((r) => setTimeout(r, 4000));
    try { await api(`/${call.sessionId}/hangup`); } catch { /* already gone */ }
  }));
}

// Handle one verified webhook event. Returns quickly; the call itself runs in the background.
export function handleLiveWebhook(event, { webhookId, llm, log = console } = {}) {
  if (webhookId) {
    if (seenWebhooks.has(webhookId)) return;
    seenWebhooks.add(webhookId);
    setTimeout(() => seenWebhooks.delete(webhookId), 3600_000).unref?.();
  }
  if (!['live.transport.incoming', 'live.call.incoming'].includes(event?.type)) return;
  const data = event.data || {};
  const sessionId = data.session_id || data.call_id;
  if (!sessionId) return;
  const h = data.sip_headers;
  const call = new LiveCall({
    sessionId,
    callSid: sipHeader(h, 'X-FD-CallSid') || sessionId,
    callerNumber: sipHeader(h, 'X-FD-Caller'),
    callerCity: sipHeader(h, 'X-FD-City'),
    clubId: sipHeader(h, 'X-FD-Club'),
    mode: sipHeader(h, 'X-FD-Mode'),
    llm,
    log,
  });
  call.start().catch((err) => log.error?.({ err: err.message }, 'gpt-live call failed'));
}

export class LiveCall {
  constructor({ sessionId, callSid, callerNumber, callerCity = '', clubId, mode, llm, log = console, connect }) {
    this.sessionId = sessionId;
    this.callSid = callSid;
    this.mode = mode;
    this.log = log;
    this.connect = connect ?? ((url, opts) => new WebSocket(url, opts));
    this.conv = new Conversation({
      callSid, callerNumber, callerCity, presetClubId: knowledge.clubs[clubId] ? clubId : null,
      mode: mode || null, llm, engine: 'gpt-live',
    });
    this.callerBuf = '';
    this.voiceBuf = '';
    this.running = Promise.resolve();
    this.lastVoiceAt = 0;
    this.ended = false;
    this.n = 0;
  }

  async start() {
    this.voice = pickVoice();
    const guess = guessClubFromNumber(this.conv.callerNumber, this.conv.callerCity);
    this.log.info?.({ callSid: this.callSid, voice: this.voice, callerCity: this.conv.callerCity || null,
      guessTown: guess?.town || null, guessClubs: guess?.clubs || [] }, 'CALL_START');
    const accept = (voice) => api(`/${this.sessionId}/accept`, {
      session: {
        type: 'live',
        model: config.liveModel,
        instructions: voiceInstructions(),
        input: [{ role: 'developer', content: [{ type: 'input_text', text: greetingInput(this.mode, voice) }] }],
        audio: { output: { voice } },
        delegation: { type: 'client', acknowledgement_delay_ms: 800 },
      },
    });
    try {
      await accept(this.voice);
    } catch (err) {
      // An audition voice the API rejects should not drop the call: fall back to the default voice.
      if (this.voice === config.liveVoice) throw err;
      this.log.error?.({ err: err.message, voice: this.voice }, 'voice rejected, using default');
      this.voice = config.liveVoice;
      await accept(this.voice);
    }
    this.conv.prewarm();
    activeCalls.add(this);
    this.attach();
  }

  attach() {
    const ws = this.connect(`wss://api.openai.com/v1/live/sessions/${this.sessionId}/attach`, {
      headers: { Authorization: `Bearer ${config.openaiApiKey}` },
    });
    this.ws = ws;
    ws.on('message', (raw) => {
      let ev;
      try { ev = JSON.parse(raw.toString()); } catch { return; }
      this.onEvent(ev);
    });
    ws.on('close', () => this.finish('socket closed'));
    ws.on('error', (err) => this.log.error?.({ err: err.message }, 'gpt-live socket error'));
  }

  send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ event_id: `fd_${++this.n}`, ...obj }));
  }

  onEvent(ev) {
    switch (ev.type) {
      case 'session.input_transcript.delta':
        this.callerBuf += ev.delta || '';
        break;
      case 'session.output_transcript.delta':
        this.voiceBuf += ev.delta || '';
        this.lastVoiceAt = Date.now();
        break;
      case 'session.delegation.created': {
        // Log the event's shape (no values) so we can see whether GPT-Live sends any text of its own with a hand-off.
        const d = ev.delegation || {};
        if (!this.loggedDelegation) {
          this.loggedDelegation = true;
          console.log('DELEGATION_SHAPE', JSON.stringify({ event: Object.keys(ev), delegation: Object.keys(d) }));
        }
        // Any text GPT-Live writes with the hand-off (it hears the caller's tone) goes to Claude as a note.
        const note = ['query', 'input', 'instructions', 'summary', 'reason', 'description', 'arguments', 'request']
          .map((k) => d[k]).find((v) => typeof v === 'string' && v.trim());
        this.delegate(d.id, note);
        break;
      }
        break;
      case 'session.closed':
        this.finish('session closed');
        break;
      case 'error':
        this.log.error?.({ err: ev.error?.message }, 'gpt-live error event');
        break;
      default:
    }
  }

  // Turn what was said since the last delegation into one caller turn for Claude.
  takeTurnText(note) {
    const caller = this.callerBuf.replace(/\s+/g, ' ').trim();
    const voice = this.voiceBuf.replace(/\s+/g, ' ').trim();
    this.callerBuf = '';
    this.voiceBuf = '';
    const parts = [];
    if (voice) parts.push(`(The voice assistant said: "${voice}")`);
    if (note) parts.push(`(Voice assistant's note: ${note.replace(/\s+/g, ' ').trim().slice(0, 300)})`);
    parts.push(caller || '(The caller\'s words were not caught clearly.)');
    return parts.join('\n');
  }

  delegate(delegationId, note) {
    if (!delegationId || this.ended) return;
    // Claude answers in about a second, so skip GPT-Live's automatic "let me check" line.
    // An empty thinking append cancels pending automatic acknowledgements.
    this.send({ type: 'session.thinking.append', delegation_id: delegationId, content: '' });
    const text = this.takeTurnText(note);
    const prev = this.running;
    this.running = (async () => {
      await prev;
      if (this.ended) return;
      const t0 = Date.now();
      let reply = '';
      try {
        // If Claude is ever slow, keep the caller company instead of leaving dead air.
        const slow = setTimeout(() => this.send({ type: 'session.commentary.append', delegation_id: delegationId,
          content: 'Still checking on that, one moment.' }), 8000);
        let result;
        try {
          var toolsBefore = this.conv.toolsUsed.length;
          result = await this.conv.respond(text, { onText: (d) => { reply += d; } });
        } finally { clearTimeout(slow); }
        const { action } = result;
        console.log('TIMING', JSON.stringify({ engine: 'gpt-live', claudeMs: Date.now() - t0, chars: reply.length }));
        // What was heard, what Lily said and which tools ran, so a test call can be checked in the host's logs.
        console.log('TURN', JSON.stringify({ callSid: this.callSid, heard: (text || '').slice(0, 300), said: reply.trim().slice(0, 300),
          tools: this.conv.toolsUsed.slice(toolsBefore) }));
        const content = forSpeech(reply.trim()) || (action ? '' : 'Sorry, could you say that one more time?');
        const sentAt = Date.now();
        if (content) this.send({ type: 'session.commentary.append', delegation_id: delegationId, content });
        if (action) await this.endWith(action, sentAt);
      } catch (err) {
        this.log.error?.({ err: err.message }, 'claude turn failed');
        this.send({ type: 'session.commentary.append', delegation_id: delegationId,
          content: 'Sorry, I\'m having trouble right now. Please call back during staffed hours or visit f d gyms dot com.' });
      }
    })();
  }

  // Let the last sentence play, then hang up the OpenAI leg. Twilio's <Dial> action then
  // runs the transfer (pending action) or ends the call.
  async endWith(action, sentAt) {
    this.ended = true;
    if (action.type === 'transfer') setPendingAction(this.callSid, action);
    const deadline = sentAt + 20_000;
    await new Promise((resolve) => {
      const tick = () => {
        const spokeSince = this.lastVoiceAt > sentAt;
        const quiet = Date.now() - this.lastVoiceAt > 1500;
        if ((spokeSince && quiet) || Date.now() > deadline) return resolve();
        setTimeout(tick, 250);
      };
      setTimeout(tick, 1000);
    });
    try { await api(`/${this.sessionId}/hangup`); } catch (err) { this.log.error?.({ err: err.message }, 'gpt-live hangup failed'); }
  }

  finish(reason) {
    if (this.finished) return;
    this.finished = true;
    this.ended = true;
    activeCalls.delete(this);
    this.conv.finish({ endedWith: reason, engine: 'gpt-live' }).catch(() => {});
    try { this.ws?.close(); } catch { /* already closed */ }
  }
}
