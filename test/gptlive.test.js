import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const secretBytes = crypto.randomBytes(24);
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';
process.env.LOG_DIR = mkdtempSync(path.join(tmpdir(), 'fdlive-'));
process.env.PUBLIC_BASE_URL = 'https://voice.example.com';
process.env.LOG_LEVEL = 'silent';
process.env.VOICE_ENGINE = 'gpt-live';
process.env.OPENAI_API_KEY = 'test-key';
process.env.OPENAI_PROJECT_ID = 'proj_test123';
process.env.OPENAI_WEBHOOK_SECRET = `whsec_${secretBytes.toString('base64')}`;

const { buildServer } = await import('../src/server.js');
const { LiveCall, verifyOpenAIWebhook } = await import('../src/gptlive.js');
const { takePendingAction } = await import('../src/actions.js');
const { knowledge } = await import('../src/config.js');

function fakeLlm(script) {
  const calls = [];
  return {
    calls,
    beta: { messages: {
      create: async () => ({ usage: {} }),
      stream(params) {
        calls.push(structuredClone(params));
        const reply = script.shift();
        const handlers = [];
        return {
          on(ev, cb) { if (ev === 'text') handlers.push(cb); return this; },
          async finalMessage() {
            for (const b of reply.content) if (b.type === 'text') handlers.forEach((h) => h(b.text));
            return { stop_reason: reply.stop_reason, content: reply.content };
          },
        };
      },
    } },
  };
}

function fakeSocket() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (s) => ws.sent.push(JSON.parse(s));
  ws.close = () => {};
  return ws;
}

test('incoming call is sent to OpenAI over SIP with our details as headers', async () => {
  const app = buildServer({ llm: fakeLlm([]) });
  const res = await app.inject({ method: 'POST', url: '/voice/incoming',
    payload: 'CallSid=CA1&From=%2B16015550123&To=%2B16016749464', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.match(res.body, /<Dial[^>]*answerOnBridge="true"[^>]*action="https:\/\/voice.example.com\/voice\/after-live"/);
  assert.match(res.body, /sip:proj_test123@sip\.api\.openai\.com;transport=tls;secure=true\?X-FD-CallSid=CA1&amp;X-FD-Caller=%2B16015550123/);
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.match(health.json().voice, /gpt-live/);
  await app.close();
});

test('if the OpenAI leg fails, the caller falls back to the ElevenLabs version', async () => {
  const app = buildServer({ llm: fakeLlm([]) });
  const res = await app.inject({ method: 'POST', url: '/voice/after-live',
    payload: 'CallSid=CA9&DialCallStatus=failed', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.match(res.body, /<ConversationRelay/);
  await app.close();
});

test('webhook signatures are checked', async () => {
  const body = JSON.stringify({ type: 'live.transport.incoming', data: { session_id: 'sess_1' } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', secretBytes).update(`wh_1.${ts}.${body}`).digest('base64');
  const headers = { 'webhook-id': 'wh_1', 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
  assert.equal(verifyOpenAIWebhook(body, headers), true);
  assert.equal(verifyOpenAIWebhook(body + ' ', headers), false);
  assert.equal(verifyOpenAIWebhook(body, { ...headers, 'webhook-signature': 'v1,nope' }), false);

  const app = buildServer({ llm: fakeLlm([]) });
  const bad = await app.inject({ method: 'POST', url: '/openai/webhook', payload: body,
    headers: { 'content-type': 'application/json', ...headers, 'webhook-signature': 'v1,nope' } });
  assert.equal(bad.statusCode, 401);
  await app.close();
});

test('a delegation runs Claude and hands its reply back to the voice', async () => {
  const fetches = [];
  globalThis.fetch = async (url, init) => { fetches.push({ url, body: init.body && JSON.parse(init.body) }); return { ok: true, text: async () => '' }; };
  const llm = fakeLlm([{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Live 2 Lead is $20 every two weeks.' }] }]);
  const ws = fakeSocket();
  const call = new LiveCall({ sessionId: 'sess_1', callSid: 'CA1', callerNumber: '+16015550123', clubId: 'laurel', mode: '', llm, connect: () => ws });
  await call.start();
  assert.match(fetches[0].url, /\/v1\/live\/sessions\/sess_1\/accept$/);
  assert.equal(fetches[0].body.session.delegation.type, 'client');
  assert.match(fetches[0].body.session.input[0].content[0].text, /Lily, an AI assistant\. This call is recorded\. How can I help/);

  ws.emit('message', JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Which club?' }));
  ws.emit('message', JSON.stringify({ type: 'session.input_transcript.delta', delta: 'Laurel. How much is ' }));
  ws.emit('message', JSON.stringify({ type: 'session.input_transcript.delta', delta: 'a membership?' }));
  ws.emit('message', JSON.stringify({ type: 'session.delegation.created', delegation: { id: 'del_1', target: 'client' } }));
  await call.running;

  const userTurn = llm.calls[0].messages.at(-1).content;
  assert.match(userTurn, /Laurel\. How much is a membership\?/);
  assert.match(userTurn, /voice assistant said: "Which club\?"/);
  assert.match(JSON.stringify(llm.calls[0].system), /separate voice assistant/);
  const out = ws.sent.find((e) => e.type === 'session.commentary.append');
  assert.equal(out.delegation_id, 'del_1');
  assert.equal(out.content, 'Liv 2 Lead is $20 every two weeks.');
});

test('a transfer ends the OpenAI leg and leaves the transfer for Twilio', async () => {
  const all = ['00:00', '23:59'];
  knowledge.clubs.laurel.staffedHours = { sun: all, mon: all, tue: all, wed: all, thu: all, fri: all, sat: all };
  knowledge.clubs.laurel.transferNumbers = ['+16015550101'];
  const fetches = [];
  globalThis.fetch = async (url) => { fetches.push(url); return { ok: true, text: async () => '' }; };
  const llm = fakeLlm([
    { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Connecting you now.' }, { type: 'tool_use', id: 't1', name: 'transfer_call', input: { club_id: 'laurel', reason: 'billing', summary: 'billing question' } }] },
  ]);
  const ws = fakeSocket();
  const call = new LiveCall({ sessionId: 'sess_2', callSid: 'CA2', callerNumber: '+16015550123', clubId: 'laurel', mode: '', llm, connect: () => ws });
  await call.start();
  ws.emit('message', JSON.stringify({ type: 'session.input_transcript.delta', delta: 'I have a billing question' }));
  ws.emit('message', JSON.stringify({ type: 'session.delegation.created', delegation: { id: 'del_2' } }));
  // The voice speaks the handoff line, then goes quiet.
  setTimeout(() => ws.emit('message', JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Connecting you now.' })), 50);
  await call.running;
  assert.ok(fetches.some((u) => /sess_2\/hangup$/.test(u)));
  assert.equal(takePendingAction('CA2')?.type, 'transfer');
});

test('caller area code and prefix give an educated club guess', async () => {
  const { guessClubFromNumber } = await import('../src/config.js');
  const { dynamicContext } = await import('../src/prompt.js');
  const prefix = Object.entries(knowledge.callerArea.prefixes).find(([, t]) => t === 'Laurel')[0];
  const guess = guessClubFromNumber(`+1${prefix}1234`);
  assert.deepEqual(guess.clubs, ['laurel']);
  assert.match(dynamicContext({ callerNumber: `+1${prefix}1234` }), /Likely club .*Laurel\. Confirm/);
  assert.equal(guessClubFromNumber('+12125551234'), null);
});

test('Twilio FromCity guesses the club for cell numbers the prefix table does not know', async () => {
  const { guessClubFromNumber } = await import('../src/config.js');
  const { dynamicContext } = await import('../src/prompt.js');
  assert.deepEqual(guessClubFromNumber('+16019999999', 'HATTIESBURG').clubs, ['ellisville', 'laurel']);
  assert.deepEqual(guessClubFromNumber('+16019999999', 'BAY ST LOUIS').clubs, ['picayune']);
  assert.match(dynamicContext({ callerNumber: '+16019999999', callerCity: 'PICAYUNE' }), /Likely club .*Picayune\. Confirm/);
  // Unknown town still reaches the assistant so it can pick the nearest club.
  assert.match(dynamicContext({ callerNumber: '+16019999999', callerCity: 'SOMEWHERE' }), /first issued in Somewhere/);
});

test('SIP headers carry the caller town', async () => {
  const { liveDialTwiml } = await import('../src/gptlive.js');
  assert.match(liveDialTwiml({ callSid: 'CA1', from: '+16015550000', city: 'LAUREL' }), /X-FD-City=LAUREL/);
});

test('prompt keeps her on task and pushes one relevant offer', async () => {
  const { staticSystemPrompt } = await import('../src/prompt.js');
  const p = staticSystemPrompt();
  assert.match(p, /Do not discuss religion, politics/);
  assert.match(p, /lead generation/);
});

test('promo sheet links are read as all tabs; table cells stay separated', async () => {
  const { promoFetchUrl, htmlToText } = await import('../src/website.js');
  assert.equal(promoFetchUrl('https://docs.google.com/spreadsheets/d/abc-1/edit?usp=sharing'), 'https://docs.google.com/spreadsheets/d/abc-1/gviz/tq?tqx=out:csv');
  assert.equal(promoFetchUrl('https://docs.google.com/document/d/xyz/edit'), 'https://docs.google.com/document/d/xyz/export?format=txt');
  assert.match(htmlToText('<table><tr><td>New Years</td><td>January</td></tr></table>'), /New Years \| January/);
});

test('promo sheet rows: only promos running today are passed to the assistant', async () => {
  const { parseCsv, promoRunsOn } = await import('../src/website.js');
  const csv = '"Month","Dates","Price","Terms","Who qualifies","Clubs",""\n"December","12/1-12/31","$20 join fee","Join for $20, two weeks free","New members","All clubs",""\n"December","12/21-12/31","$359.99 PIF","1 year","New members","All clubs",""\n"January","1/04-1/31","$20.27 join fee","x","New members","All clubs",""\n"March","3/01/3/29","Lucky 17","x","New members","All clubs",""';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].Price, '$20 join fee');
  const dec16 = new Date(2026, 11, 16);
  assert.deepEqual(rows.filter((r) => promoRunsOn(r, dec16)).map((r) => r.Price), ['$20 join fee']);
  assert.deepEqual(rows.filter((r) => promoRunsOn(r, new Date(2026, 11, 22))).map((r) => r.Price), ['$20 join fee', '$359.99 PIF']);
  assert.deepEqual(rows.filter((r) => promoRunsOn(r, new Date(2027, 0, 2))).map((r) => r.Price), []);
  assert.deepEqual(rows.filter((r) => promoRunsOn(r, new Date(2027, 0, 10))).map((r) => r.Price), ['$20.27 join fee']);
  assert.deepEqual(rows.filter((r) => promoRunsOn(r, new Date(2027, 2, 17))).map((r) => r.Price), ['Lucky 17']);
});
