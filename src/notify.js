import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

// Append one JSON line per event to logs/calls.jsonl and forward it to the webhook (n8n).
export async function notify(event) {
  const record = { at: new Date().toISOString(), ...event };
  try {
    await mkdir(config.logDir, { recursive: true });
    await appendFile(path.join(config.logDir, 'calls.jsonl'), JSON.stringify(record) + '\n');
  } catch (err) {
    console.error('log write failed', err.message);
  }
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
