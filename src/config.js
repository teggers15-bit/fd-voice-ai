import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  port: Number(process.env.PORT || 8080),
  // Public https URL of this server, no trailing slash (e.g. https://fd-voice.example.com)
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:8080').replace(/\/$/, ''),
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
  validateTwilioSignature: bool(process.env.VALIDATE_TWILIO_SIGNATURE, true),
  model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  effort: process.env.CLAUDE_EFFORT || 'low',
  // Sonnet 5.5 defaults to 'between_tools' (no thinking before speaking) for faster replies on calls.
  // Set CLAUDE_MODEL=claude-opus-5-5 to go back to Opus (thinking then stays on).
  thinking: process.env.CLAUDE_THINKING ?? ((process.env.CLAUDE_MODEL || 'claude-sonnet-5-5') === 'claude-sonnet-5-5' ? 'between_tools' : ''),
  // ElevenLabs voice id for ConversationRelay. Blank = Twilio's default ElevenLabs voice.
  voice: process.env.TTS_VOICE || '',
  recordCalls: bool(process.env.RECORD_CALLS, true),
  quotePrices: bool(process.env.QUOTE_PRICES, true),
  websiteBase: (process.env.WEBSITE_BASE ?? 'https://fdgyms.com').replace(/\/$/, ''),
  websiteRefreshHours: Number(process.env.WEBSITE_REFRESH_HOURS || 6),
  notifySmsTo: process.env.NOTIFY_SMS_TO || '',
  notifySmsFrom: process.env.NOTIFY_SMS_FROM || '',
  messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID || '',
  smsEnabled: bool(process.env.SMS_ENABLED, false),
  // n8n (or any) webhook that receives messages, tour requests, voicemails and call summaries.
  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || '',
  // Which voice runs the call: 'relay' (Twilio ConversationRelay + ElevenLabs) or 'gpt-live'
  // (OpenAI GPT-Live voice over SIP, Claude still decides every answer). Switch back by setting 'relay'.
  voiceEngine: (process.env.VOICE_ENGINE || 'relay').toLowerCase(),
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiProjectId: process.env.OPENAI_PROJECT_ID || '',
  openaiWebhookSecret: process.env.OPENAI_WEBHOOK_SECRET || '',
  liveModel: process.env.GPT_LIVE_MODEL || 'gpt-live-1.1',
  liveVoice: process.env.GPT_LIVE_VOICE || 'marin',
  // Full SIP URI override, if Twilio needs different transport settings.
  liveSipUri: process.env.GPT_LIVE_SIP_URI || '',
  logDir: process.env.LOG_DIR || path.join(root, 'logs'),
  mockLlm: bool(process.env.MOCK_LLM, false),
  knowledgeDir: process.env.KNOWLEDGE_DIR || path.join(root, 'knowledge'),
};

export function loadKnowledge(dir = config.knowledgeDir) {
  const clubsFile = JSON.parse(readFileSync(path.join(dir, 'clubs.json'), 'utf8'));
  const answers = readFileSync(path.join(dir, 'fd-answers.md'), 'utf8');
  const prices = readFileSync(path.join(dir, 'prices.md'), 'utf8');
  let callerArea = { townClubs: {}, prefixes: {} };
  try { callerArea = JSON.parse(readFileSync(path.join(dir, 'caller-area.json'), 'utf8')); } catch { /* optional */ }
  return { ...clubsFile, answers, prices, callerArea };
}

// Educated guess at the caller's club from where their number was first issued (NPA-NXX).
export function guessClubFromNumber(number) {
  const m = /^\+1(\d{6})\d{4}$/.exec(number || '');
  if (!m) return null;
  const town = knowledge.callerArea?.prefixes?.[m[1]];
  if (!town) return null;
  const clubs = (knowledge.callerArea.townClubs?.[town] || []).filter((id) => knowledge.clubs[id]);
  return clubs.length ? { town, clubs } : null;
}

export const knowledge = loadKnowledge();

// Map a keypad digit (the old phone menu extensions) to a club id.
export function clubByExtension(digit) {
  return Object.entries(knowledge.clubs).find(([, c]) => c.extension === String(digit))?.[0] ?? null;
}
