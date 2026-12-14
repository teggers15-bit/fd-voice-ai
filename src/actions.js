// What to do with a call after the AI leg ends (transfer, hang up, message after failed transfer).
import twilio from 'twilio';
import { config, knowledge } from './config.js';

const { VoiceResponse } = twilio.twiml;
const pending = new Map(); // callSid -> action

export function setPendingAction(callSid, action) {
  pending.set(callSid, action);
  setTimeout(() => pending.delete(callSid), 10 * 60 * 1000).unref();
}
export function takePendingAction(callSid) {
  const a = pending.get(callSid);
  pending.delete(callSid);
  return a;
}

// TwiML that starts the AI leg (Twilio ConversationRelay, ElevenLabs voice).
export function aiLegTwiml({ clubId = '', mode = '', greeting }) {
  const r = new VoiceResponse();
  const wsBase = config.publicBaseUrl.replace(/^http/, 'ws');
  const connect = r.connect({ action: `${config.publicBaseUrl}/voice/after-ai` });
  const attrs = {
    url: `${wsBase}/relay`,
    welcomeGreeting: greeting,
    welcomeGreetingInterruptible: 'speech',
    language: 'en-US',
    // Detect English or Spanish on every caller turn (Deepgram multilingual).
    transcriptionLanguage: 'multi',
    ttsProvider: 'ElevenLabs',
    transcriptionProvider: 'Deepgram',
    interruptible: 'any',
    dtmfDetection: 'true',
  };
  if (config.voice) attrs.voice = config.voice;
  const cr = connect.conversationRelay(attrs);
  cr.language({ code: 'es-US', ttsProvider: 'ElevenLabs', transcriptionProvider: 'Deepgram', ...(config.voice ? { voice: config.voice } : {}) });
  cr.parameter({ name: 'clubId', value: clubId });
  cr.parameter({ name: 'mode', value: mode });
  return r.toString();
}

// Sequential transfer: ring number i; on no answer, the Dial action moves to i+1.
export function dialTwiml({ callSid, clubId, i, reason }) {
  const club = knowledge.clubs[clubId];
  const numbers = (club?.transferNumbers || []).filter(Boolean);
  const r = new VoiceResponse();
  if (i >= numbers.length) {
    // Nobody picked up: back to the AI to take a message.
    r.redirect({ method: 'POST' }, `${config.publicBaseUrl}/voice/ai?mode=transfer_failed&clubId=${encodeURIComponent(clubId)}`);
    return r.toString();
  }
  const q = new URLSearchParams({ clubId, i: String(i + 1), reason: reason || '' });
  const dial = r.dial({ timeout: 18, action: `${config.publicBaseUrl}/voice/dial-next?${q}` });
  dial.number({ url: `${config.publicBaseUrl}/voice/whisper?${new URLSearchParams({ clubId, reason: reason || '' })}` }, numbers[i]);
  return r.toString();
}

export function whisperTwiml({ clubId, reason }) {
  const r = new VoiceResponse();
  const club = knowledge.clubs[clubId]?.name ?? 'Fitness Depot';
  r.say(`Fitness Depot phone assistant. Transferring a ${club} caller${reason ? ` about ${reason}` : ''}.`);
  return r.toString();
}

export function hangupTwiml() {
  const r = new VoiceResponse();
  r.hangup();
  return r.toString();
}
