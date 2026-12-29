import { appendFile, mkdir } from 'node:fs/promises';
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
  try {
    const res = await fetch(config.notifyWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    });
    if (!res.ok) console.error('notify webhook', res.status);
  } catch (err) {
    console.error('notify webhook failed', err.message);
  }
}
