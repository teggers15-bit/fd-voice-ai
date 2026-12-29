import { appendFile, mkdir } from 'node:fs/promises';
import { createPrivateKey, createPublicKey, hkdfSync, randomUUID, sign } from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import { sendSms, smsReady } from './sms.js';

// Append one JSON line per event to logs/calls.jsonl and forward it to the webhook (n8n).
export async function notify(event) {
  const record = { at: new Date().toISOString(), ...event };
  try {
    await mkdir(config.logDir, { recursive: true });
    await appendFile(path.join(config.logDir, 'calls.jsonl'), JSON.stringify(record) + '\n');
  } catch (err) {
    console.error('log write failed', err.message);
  }
  // Messages and tour requests also go by text to NOTIFY_SMS_TO (comma separated), once texting is on.
  if (['message', 'callback', 'tour_request'].includes(record.type) && config.notifySmsTo && smsReady()) {
    const label = { message: 'Message', callback: 'Callback request', tour_request: 'Tour request' }[record.type];
    const mood = record.caller_mood && record.caller_mood !== 'calm' ? ` Caller seemed ${record.caller_mood}.` : '';
    const body = `FD phone AI. ${label}, ${record.clubName}: ${record.caller_name}, ${record.callback_number}. ${record.message}${mood}`.slice(0, 600);
    for (const to of config.notifySmsTo.split(',').map((s) => s.trim()).filter(Boolean)) {
      try { await sendSms(to, body); } catch (err) { console.error('notify sms failed', err.message); }
    }
  }
  // Always print it, so it is visible in the host's logs even with nothing else set up.
  if (record.type !== 'call_summary') console.log('NOTICE', JSON.stringify(record));
  if (!config.notifyWebhookUrl) return;
  await postSigned({ eventId: randomUUID(), ...withoutTranscript(record) });
}

function withoutTranscript(r) {
  const { transcript, ...rest } = r;
  return rest;
}

// Posts to the call-log webhook are signed with an Ed25519 key derived from TWILIO_AUTH_TOKEN, so nothing
// new has to be stored. n8n holds only the public key (shown on /health). Changing the Twilio token
// changes the key, and n8n must then get the new public key.
let keys;
function signingKeys() {
  if (keys !== undefined) return keys;
  if (!config.twilioAuthToken) return (keys = null);
  const seed = Buffer.from(hkdfSync('sha256', config.twilioAuthToken, Buffer.alloc(0), 'fd-lily-calls-v1', 32));
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  keys = { privateKey, publicKeyB64: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64') };
  return keys;
}

export const webhookPublicKey = () => signingKeys()?.publicKeyB64 ?? null;

export async function postSigned(event) {
  const k = signingKeys();
  const payload = JSON.stringify(event);
  for (let attempt = 0; attempt < 3; attempt++) {
    const ts = Date.now();
    const sig = k ? sign(null, Buffer.from(`${ts}.${payload}`), k.privateKey).toString('base64') : null;
    try {
      const res = await fetch(config.notifyWebhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, ts, sig }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) return { status: res.status, body: await res.text().catch(() => '') };
      console.error('notify webhook', res.status);
      if (res.status < 500) return { status: res.status, body: await res.text().catch(() => '') };
    } catch (err) {
      console.error('notify webhook failed', err.message);
    }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return { status: 'failed' };
}
