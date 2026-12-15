// WebSocket handler for Twilio ConversationRelay. Twilio does speech-to-text and the ElevenLabs
// voice; this file passes caller text to Claude and streams Claude's words back.
import { Conversation } from './brain.js';
import { clubByExtension, knowledge } from './config.js';
import { setPendingAction } from './actions.js';

const IDLE_MS = 20_000;

// The voice reads "Live 2 Lead" as "lyve" (as in alive). FD says "liv" (rhymes with give), so spell it
// that way before it reaches the voice. Only the capitalized word changes, so "do you live nearby" is untouched.
export function forSpeech(text) {
  return text.replace(/\b(Live|LIVE)\b/g, 'Liv');
}
const MAX_CALL_MS = 12 * 60_000;

export function handleRelaySocket(socket, { llm, onSetup } = {}) {
  let conv;
  let callSid;
  let current = null; // AbortController for the reply being spoken
  let running = Promise.resolve(); // previous turn, so turns never overlap
  let ended = false;
  let idleTimer;
  let idleStrikes = 0;
  const maxTimer = setTimeout(() => runTurn('[The call has gone on a long time. Wrap up politely, offer to take a message if needed, and end the call.]'), MAX_CALL_MS);

  const send = (obj) => { if (socket.readyState === 1) socket.send(JSON.stringify(obj)); };
  let lang = 'en-US'; // follows the language detected on the caller's last turn

  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleStrikes += 1;
      runTurn(idleStrikes >= 2
        ? '[The caller has been silent again. Say goodbye and end the call.]'
        : '[The caller has been silent for 20 seconds. Ask if they are still there.]');
    }, IDLE_MS);
  }

  async function runTurn(text) {
    if (ended || !conv) return;
    clearTimeout(idleTimer);
    current?.abort();
    const ac = new AbortController();
    current = ac;
    const prev = running;
    let release;
    running = new Promise((r) => { release = r; });
    await prev;
    if (ac.signal.aborted || ended) { release(); return; }
    let sentAny = false;
    const t0 = Date.now();
    let firstMs = null;
    try {
      const { action, interrupted } = await conv.respond(text, {
        signal: ac.signal,
        onText: (delta) => {
          if (ac.signal.aborted || !delta) return;
          sentAny = true;
          if (firstMs === null) firstMs = Date.now() - t0;
          send({ type: 'text', token: forSpeech(delta), last: false, lang });
        },
      });
      console.log('TIMING', JSON.stringify({ callSid, firstWordMs: firstMs, turnMs: Date.now() - t0, model: process.env.CLAUDE_MODEL || 'default' }));
      if (interrupted || ac.signal.aborted) return;
      if (sentAny) send({ type: 'text', token: '', last: true, lang });
      if (action) {
        ended = true;
        setPendingAction(callSid, action);
        await conv.finish({ endedWith: action.type, outcome: action.outcome ?? action.reason });
        // Give the last sentence a moment to play before handing control back to Twilio.
        setTimeout(() => send({ type: 'end', handoffData: JSON.stringify({ action: action.type }) }), 1500);
        return;
      }
      armIdle();
    } catch (err) {
      console.error('turn failed', err);
      send({ type: 'text', token: "Sorry, I'm having trouble right now. Please call back during staffed hours, or visit f d gyms dot com.", last: true });
      ended = true;
      setPendingAction(callSid, { type: 'hangup', outcome: 'error' });
      setTimeout(() => send({ type: 'end', handoffData: '{"action":"hangup"}' }), 6000);
    } finally {
      if (current === ac) current = null;
      release();
    }
  }

  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    switch (msg.type) {
      case 'setup': {
        callSid = msg.callSid;
        const p = msg.customParameters || {};
        const presetClubId = knowledge.clubs[p.clubId] ? p.clubId : null;
        conv = new Conversation({ callSid, callerNumber: msg.from, presetClubId, mode: p.mode || null, llm });
        conv.prewarm();
        if (!p.mode) onSetup?.(callSid);
        armIdle();
        break;
      }
      case 'prompt':
        if (msg.last === false) return; // partial transcript
        idleStrikes = 0;
        if (typeof msg.lang === 'string') {
          if (msg.lang.toLowerCase().startsWith('es')) lang = 'es-US';
          else if (msg.lang.toLowerCase().startsWith('en')) lang = 'en-US';
        }
        runTurn(msg.voicePrompt);
        break;
      case 'dtmf': {
        idleStrikes = 0;
        const clubId = clubByExtension(msg.digit);
        runTurn(clubId
          ? `[Caller pressed ${msg.digit}, the old menu key for ${knowledge.clubs[clubId].name}]`
          : `[Caller pressed ${msg.digit}]`);
        break;
      }
      case 'interrupt':
        current?.abort();
        break;
      case 'error':
        console.error('ConversationRelay error', msg.description);
        break;
      default:
        break;
    }
  });

  socket.on('close', async () => {
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    current?.abort();
    if (conv && !ended) {
      ended = true;
      await conv.finish({ endedWith: 'caller_hung_up' });
    }
  });
}
