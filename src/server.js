import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import twilio from 'twilio';
import { config, knowledge } from './config.js';
import { welcomeGreeting } from './prompt.js';
import { aiLegTwiml, dialTwiml, whisperTwiml, hangupTwiml, takePendingAction } from './actions.js';
import { handleRelaySocket } from './relay.js';
import { notify, webhookPublicKey, postSigned } from './notify.js';
import { startWebsiteRefresh, websiteSnapshot } from './website.js';
import { startTrainonRefresh, trainonReady, trainonIsStaging, trainonSnapshot } from './trainon.js';
import { liveEnabled, liveDialTwiml, verifyOpenAIWebhook, handleLiveWebhook, endAllLiveCalls, liveCallCount } from './gptlive.js';

const twilioClient = config.twilioAccountSid && config.twilioAuthToken
  ? twilio(config.twilioAccountSid, config.twilioAuthToken) : null;

// Optional: map a forwarded-from number to a club (for a club that gets its own line later).
// Format: FORWARDED_FROM_CLUBS="+16015550101=laurel,+16015550102=ellisville"
const forwardedMap = Object.fromEntries((process.env.FORWARDED_FROM_CLUBS || '')
  .split(',').map((p) => p.split('=').map((x) => x.trim())).filter(([n, c]) => n && knowledge.clubs[c]));

export function buildServer({ llm } = {}) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' } });
  app.register(formbody);
  app.register(websocket);

  const twiml = (reply, xml) => reply.type('text/xml').send(xml);

  // Reject requests that are not signed by Twilio.
  app.addHook('preHandler', async (req, reply) => {
    if (!config.validateTwilioSignature || !req.url.startsWith('/voice/')) return;
    const sig = req.headers['x-twilio-signature'];
    const ok = sig && twilio.validateRequest(config.twilioAuthToken, sig, config.publicBaseUrl + req.url, req.body || {});
    if (!ok) return reply.code(403).send('bad signature');
  });

  // Sends one fixed, harmless test event to the call-log webhook (dated 2020, no real person) and shows the reply.
  app.get('/notify-test', async () => {
    if (!config.notifyWebhookUrl) return { ok: false, reason: 'no webhook url' };
    const r = await postSigned({ eventId: 'server-test-1', type: 'message', at: '2020-01-01T12:00:00Z', club_id: 'laurel',
      clubName: 'Laurel', kind: 'message', caller_name: 'Test Event', callback_number: '+10000000000',
      message: 'Server signing test. Ignore.', caller_mood: 'calm' });
    return { ok: r?.status === 200, ...r };
  });

  app.get('/health', async () => {
    const w = websiteSnapshot();
    return { ok: true, liveCalls: liveCallCount(), webhookPublicKey: webhookPublicKey(), model: config.model, clubs: Object.keys(knowledge.clubs).length,
      website: w.fetchedAt ? { readAt: w.fetchedAt.toISOString(), chars: w.text.length } : 'not read yet',
      texting: config.smsEnabled ? 'on' : 'off', quotePrices: config.quotePrices,
      voice: liveEnabled() ? `gpt-live (${config.liveModel}, ${config.liveVoices.length ? `audition: ${config.liveVoices.join(', ')}` : config.liveVoice})` : 'elevenlabs (relay)',
      promoSources: config.promoUrls.length,
      trainon: trainonReady() ? { staging: trainonIsStaging(), base: config.trainonBaseUrl.replace(/^https:\/\//, ''), bookings: config.trainonBookings,
        clubs: Object.keys(trainonSnapshot().byOurId), assumedHours: Object.keys(trainonSnapshot().assumedHours), distinctHourSets: trainonSnapshot().hoursSets, readAt: trainonSnapshot().fetchedAt?.toISOString() ?? 'not read yet' } : 'not connected' };
  });

  // Twilio number's "A call comes in" webhook.
  app.post('/voice/incoming', async (req, reply) => {
    const b = req.body || {};
    const clubId = forwardedMap[b.ForwardedFrom] || forwardedMap[b.To] || '';
    if (liveEnabled()) return twiml(reply, liveDialTwiml({ callSid: b.CallSid, from: b.From, city: b.FromCity || b.CallerCity || '', clubId }));
    return twiml(reply, aiLegTwiml({ clubId, greeting: welcomeGreeting() }));
  });

  // Back into the AI (after a transfer nobody answered).
  app.post('/voice/ai', async (req, reply) => {
    const { mode = '', clubId = '' } = req.query;
    if (liveEnabled()) return twiml(reply, liveDialTwiml({ callSid: req.body?.CallSid, from: req.body?.From, city: req.body?.FromCity || '', clubId, mode }));
    return twiml(reply, aiLegTwiml({ clubId, mode, greeting: welcomeGreeting({ mode }) }));
  });

  // ConversationRelay session ended. Decide what happens next.
  app.post('/voice/after-ai', async (req, reply) => {
    const b = req.body || {};
    const action = takePendingAction(b.CallSid);
    if (action?.type === 'transfer') {
      return twiml(reply, dialTwiml({ callSid: b.CallSid, clubId: action.clubId, i: 0, reason: action.reason }));
    }
    if (!action && b.SessionStatus && b.SessionStatus !== 'ended' && b.SessionStatus !== 'completed') {
      req.log.error({ status: b.SessionStatus, err: b.ErrorMessage }, 'relay session failed');
      const r = new twilio.twiml.VoiceResponse();
      r.say('Sorry, our phone assistant is having trouble. Please call back during staffed hours or visit f d gyms dot com.');
      r.hangup();
      return twiml(reply, r.toString());
    }
    return twiml(reply, hangupTwiml());
  });

  // GPT-Live leg ended (OpenAI hung up, or the SIP call never connected).
  app.post('/voice/after-live', async (req, reply) => {
    const b = req.body || {};
    const action = takePendingAction(b.CallSid);
    if (action?.type === 'transfer') {
      return twiml(reply, dialTwiml({ callSid: b.CallSid, clubId: action.clubId, i: 0, reason: action.reason }));
    }
    if (!action && ['failed', 'busy', 'no-answer', 'canceled'].includes(b.DialCallStatus)) {
      // OpenAI side did not pick up: fall back to the ElevenLabs version so the caller still gets help.
      req.log.error({ status: b.DialCallStatus }, 'gpt-live leg failed, falling back to relay');
      return twiml(reply, aiLegTwiml({ clubId: '', greeting: welcomeGreeting() }));
    }
    return twiml(reply, hangupTwiml());
  });

  // OpenAI project webhook: a SIP call reached GPT-Live and is waiting to be accepted.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      req.rawBody = body;
      try { done(null, JSON.parse(body)); } catch (err) { done(err); }
    });
    scope.post('/openai/webhook', async (req, reply) => {
      if (!verifyOpenAIWebhook(req.rawBody, req.headers)) return reply.code(401).send('bad signature');
      handleLiveWebhook(req.body, { webhookId: req.headers['webhook-id'], llm, log: req.log });
      return reply.code(200).send('ok');
    });
  });

  app.post('/voice/dial-next', async (req, reply) => {
    const { clubId, i, reason } = req.query;
    const status = req.body?.DialCallStatus;
    if (status === 'completed' || status === 'answered') return twiml(reply, hangupTwiml());
    return twiml(reply, dialTwiml({ callSid: req.body?.CallSid, clubId, i: Number(i), reason }));
  });

  app.post('/voice/whisper', async (req, reply) => twiml(reply, whisperTwiml(req.query)));

  app.post('/voice/recording-status', async (req, reply) => {
    const b = req.body || {};
    if (b.RecordingStatus === 'completed') {
      await notify({ type: 'recording', callSid: b.CallSid, recordingUrl: b.RecordingUrl, seconds: Number(b.RecordingDuration) });
    }
    return reply.code(204).send();
  });

  app.register(async (scope) => {
    scope.get('/relay', { websocket: true }, (socket) => handleRelaySocket(socket, {
      llm,
      onSetup: (callSid) => startRecording(callSid, app.log),
    }));
  });

  return app;
}

async function startRecording(callSid, log) {
  if (!config.recordCalls || !twilioClient || !callSid) return;
  try {
    await twilioClient.calls(callSid).recordings.create({
      recordingStatusCallback: `${config.publicBaseUrl}/voice/recording-status`,
      recordingStatusCallbackEvent: ['completed'],
    });
  } catch (err) {
    log.error({ err: err.message }, 'could not start recording');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = buildServer();
  startWebsiteRefresh();
  startTrainonRefresh();
  app.listen({ port: config.port, host: '0.0.0.0' });
  process.on('SIGTERM', async () => {
    // A deploy sends new calls to the new server first. Let calls already on this one finish on their own
    // (up to DRAIN_SECONDS, which must stay under Render's shutdown delay), then end any left politely.
    const until = Date.now() + config.drainSeconds * 1000;
    while (liveCallCount() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 1000));
    await endAllLiveCalls();
    process.exit(0);
  });
}
