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
  websiteRefreshHours: Number(process.env.WEBSITE_REFRESH_HOURS || 24),
  classifyModel: process.env.CLASSIFY_MODEL || 'claude-haiku-5-5',
  drainSeconds: Number(process.env.DRAIN_SECONDS ?? 25), // Render's default shutdown delay is 30 s; raise both together
  notifySmsTo: process.env.NOTIFY_SMS_TO ?? '+16017659715', // Mary's cell (Tyler, Dec 29 2026); set NOTIFY_SMS_TO to blank to turn off
  notifySmsFrom: process.env.NOTIFY_SMS_FROM || '',
  messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID || '',
  smsEnabled: bool(process.env.SMS_ENABLED, false),
  // n8n (or any) webhook that receives messages, tour requests, voicemails and call summaries.
  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL ?? 'https://goredocean.app.n8n.cloud/webhook/fd-lily-calls', // n8n call log for the weekly report
  // Which voice runs the call: 'relay' (Twilio ConversationRelay + ElevenLabs) or 'gpt-live'
  // (OpenAI GPT-Live voice over SIP, Claude still decides every answer). Switch back by setting 'relay'.
  voiceEngine: (process.env.VOICE_ENGINE || 'relay').toLowerCase(),
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiProjectId: process.env.OPENAI_PROJECT_ID || '',
  openaiWebhookSecret: process.env.OPENAI_WEBHOOK_SECRET || '',
  liveModel: process.env.GPT_LIVE_MODEL || 'gpt-live-1.1',
  liveVoice: process.env.GPT_LIVE_VOICE || 'marin',
  // Comma list of voices to rotate through, one per call, so Tyler can audition them. Defaults to
  // all voices during testing; set GPT_LIVE_VOICES to empty (and GPT_LIVE_VOICE to the pick) to stop.
  liveVoices: (process.env.GPT_LIVE_VOICES ?? '').split(',').map((v) => v.trim()).filter(Boolean),
  // Extra marketing sources (published Google Doc/Sheet links etc.), re-read with the website.
  promoUrls: (process.env.PROMO_URLS ?? 'https://docs.google.com/spreadsheets/d/1PTMxEkqSXAGPHA8mpv19fqPubov4vBw2BFTisJNJkSY/edit').split(',').map((v) => v.trim()).filter(Boolean),
  // TrainOn Partner API. Blank key = not connected (the assistant takes messages instead).
  // Base URL defaults to TrainOn's staging copy (no texts or emails to real members).
  trainonApiKey: process.env.TRAINON_API_KEY || '',
  trainonBaseUrl: (process.env.TRAINON_BASE_URL || 'https://api.staging.dokploy.trainonapp.com').replace(/\/$/, ''),
  // Optional pins when a TrainOn club name doesn't contain our club name: "laurel=id1,wiggins=id2".
  trainonClubIds: Object.fromEntries((process.env.TRAINON_CLUB_IDS || '').split(',').map((v) => v.split('=').map((x) => x.trim())).filter(([k, v]) => k && v)),
  // Let the assistant book tours, classes and courts (not just save leads). On by default once a key is set.
  trainonBookings: bool(process.env.TRAINON_BOOKINGS, true),
  // TrainOn clubs that use the other clubs' shared desk hours while TrainOn has none for them.
  trainonAssumeHours: (process.env.TRAINON_ASSUME_HOURS ?? 'wiggins').split(',').map((v) => v.trim()).filter(Boolean),
  trainonHoursFrom: process.env.TRAINON_HOURS_FROM ?? 'website',
  trainonTimeoutMs: Number(process.env.TRAINON_TIMEOUT_MS || 5000),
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
// Twilio sends the town the number was issued in (FromCity, from the carrier's rate center), which
// also covers cell numbers. The offline prefix table is the fallback when Twilio doesn't send it.
export function guessClubFromNumber(number, city = '') {
  const townClubs = knowledge.callerArea?.townClubs || {};
  const norm = (t) => String(t || '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  const byName = Object.fromEntries(Object.keys(townClubs).map((t) => [norm(t), t]));
  const m = /^\+1(\d{6})\d{4}$/.exec(number || '');
  const candidates = [city, m && knowledge.callerArea?.prefixes?.[m[1]]].filter(Boolean);
  for (const c of candidates) {
    const town = byName[norm(c)];
    const clubs = (townClubs[town] || []).filter((id) => knowledge.clubs[id]);
    if (clubs.length) return { town, clubs };
  }
  // A town we have no mapping for: still pass it on so the assistant can pick the nearest club.
  return candidates.length ? { town: titleCase(candidates[0]), clubs: [] } : null;
}

function titleCase(t) {
  return String(t).toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export const knowledge = loadKnowledge();

// Map a keypad digit (the old phone menu extensions) to a club id.
export function clubByExtension(digit) {
  return Object.entries(knowledge.clubs).find(([, c]) => c.extension === String(digit))?.[0] ?? null;
}
