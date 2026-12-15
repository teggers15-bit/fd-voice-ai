import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const logDir = mkdtempSync(path.join(tmpdir(), 'fdvoice-'));
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';
process.env.LOG_DIR = logDir;
process.env.PUBLIC_BASE_URL = 'https://voice.example.com';
process.env.RECORD_CALLS = 'true';
process.env.LOG_LEVEL = 'silent';

const { knowledge } = await import('../src/config.js');
const { buildServer } = await import('../src/server.js');
const { isStaffed } = await import('../src/hours.js');
const { staticSystemPrompt } = await import('../src/prompt.js');

// Fake Claude: each call to stream() plays the next scripted reply.
function fakeLlm(script) {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(params, opts) {
      calls.push(structuredClone(params));
      const reply = script.shift();
      const handlers = [];
      return {
        on(ev, cb) { if (ev === 'text') handlers.push(cb); return this; },
        async finalMessage() {
          for (const b of reply.content) if (b.type === 'text') for (const w of b.text.split(/(?<= )/)) {
            if (opts?.signal?.aborted) throw new Error('aborted');
            handlers.forEach((h) => h(w));
            await new Promise((r) => setTimeout(r, 5));
          }
          return { stop_reason: reply.stop_reason, content: reply.content };
        },
      };
    } } },
  };
}

let app, base;
const script = [];
const llm = fakeLlm(script);

before(async () => {
  // Make Laurel staffed all day with a transfer number so the transfer path runs.
  const all = ['00:00', '23:59'];
  knowledge.clubs.laurel.staffedHours = { sun: all, mon: all, tue: all, wed: all, thu: all, fri: all, sat: all };
  knowledge.clubs.laurel.transferNumbers = ['+16015550101', '+16015550102'];
  app = buildServer({ llm });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

const post = (p, body) => fetch(`http://${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }).then((r) => r.text());

test('incoming call returns ConversationRelay TwiML with AI + recording disclosure', async () => {
  const xml = await post('/voice/incoming', { CallSid: 'CA1', From: '+16015559876', To: '+16015550000' });
  assert.match(xml, /<ConversationRelay url="wss:\/\/voice.example.com\/relay"/);
  assert.match(xml, /ttsProvider="ElevenLabs"/);
  assert.match(xml, /virtual assistant\. This call is recorded\. How can I help/);
  assert.match(xml, /<Connect action="https:\/\/voice.example.com\/voice\/after-ai">/);
});

test('system prompt carries FD facts, prices and the website-first rule', () => {
  const p = staticSystemPrompt();
  assert.match(p, /Children under 10 are not allowed/);
  assert.match(p, /2112 Sandy Lane/);
  assert.match(p, /\$20 every two weeks/);
  assert.match(p, /give the website figure/);
  assert.match(p, /Answer in the language the caller speaks/);
  assert.match(p, /do not say you notified a specific person/);
});

test('staffed-hours check uses club hours', () => {
  const ell = knowledge.clubs.ellisville;
  // Monday Dec 14 2026, 10:00 Central = 16:00Z; Saturday 10:00 Central
  assert.equal(isStaffed(ell, 'America/Chicago', new Date('2026-12-14T16:00:00Z')), true);
  assert.equal(isStaffed(ell, 'America/Chicago', new Date('2026-12-19T16:00:00Z')), false);
  assert.equal(isStaffed(ell, 'America/Chicago', new Date('2026-12-15T02:00:00Z')), false); // Mon 8 PM
});

test('call: caller asks for billing, AI transfers to Laurel, then sequential dial', async () => {
  script.push(
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure, which club is that for?' }] },
    { stop_reason: 'tool_use', content: [
      { type: 'text', text: 'Let me connect you now.' },
      { type: 'tool_use', id: 'tu1', name: 'transfer_call', input: { club_id: 'laurel', reason: 'billing question', summary: 'Caller sees a charge.' } },
    ] },
  );
  const ws = new WebSocket(`ws://${base}/relay`);
  const got = [];
  await new Promise((r) => ws.on('open', r));
  ws.on('message', (m) => got.push(JSON.parse(m)));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA2', from: '+16015559876', to: '+16015550000', customParameters: { clubId: '', mode: '' } }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'I have a question about a charge.', last: true }));
  await new Promise((r) => setTimeout(r, 300));
  ws.send(JSON.stringify({ type: 'dtmf', digit: '4' }));
  await new Promise((r) => setTimeout(r, 2200));

  const spoken = got.filter((m) => m.type === 'text').map((m) => m.token).join('');
  assert.equal(spoken, 'Sure, which club is that for?Let me connect you now.');
  const end = got.find((m) => m.type === 'end');
  assert.ok(end, 'session ended for handoff');
  // The keypad digit reached Claude as the Laurel hint.
  assert.match(JSON.stringify(llm.calls[1].messages), /old menu key for Laurel/);
  assert.equal(llm.calls[1].model, 'claude-sonnet-5-5');
  ws.close();

  const dial = await post('/voice/after-ai', { CallSid: 'CA2', SessionStatus: 'ended' });
  assert.match(dial, /<Dial timeout="18"/);
  assert.match(dial, /\+16015550101<\/Number>/);
  const next = await post('/voice/dial-next?clubId=laurel&i=1&reason=billing', { CallSid: 'CA2', DialCallStatus: 'no-answer' });
  assert.match(next, /\+16015550102<\/Number>/);
  const last = await post('/voice/dial-next?clubId=laurel&i=2&reason=billing', { CallSid: 'CA2', DialCallStatus: 'busy' });
  assert.match(last, /<Redirect method="POST">https:\/\/voice.example.com\/voice\/ai\?mode=transfer_failed&amp;clubId=laurel<\/Redirect>/);
  const answered = await post('/voice/dial-next?clubId=laurel&i=1', { CallSid: 'CA2', DialCallStatus: 'completed' });
  assert.match(answered, /<Hangup\/>/);
});

test('transfer outside staffed hours falls back to a message, which is logged', async () => {
  knowledge.clubs.meridian.transferNumbers = ['+16015550199'];
  knowledge.clubs.meridian.staffedHours = {};
  script.push(
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'transfer_call', input: { club_id: 'meridian', reason: 'cancel', summary: 'Wants to cancel.' } }] },
    { stop_reason: 'tool_use', content: [
      { type: 'text', text: "Nobody's at the desk right now. I'll take a message." },
      { type: 'tool_use', id: 'tu3', name: 'take_message', input: { club_id: 'meridian', kind: 'callback', caller_name: 'Pat', callback_number: '+16015559876', message: 'Wants to cancel membership.' } },
    ] },
    { stop_reason: 'tool_use', content: [
      { type: 'text', text: 'Got it. Have a good night.' },
      { type: 'tool_use', id: 'tu4', name: 'end_call', input: { outcome: 'cancel request, message taken' } },
    ] },
  );
  const ws = new WebSocket(`ws://${base}/relay`);
  const got = [];
  await new Promise((r) => ws.on('open', r));
  ws.on('message', (m) => got.push(JSON.parse(m)));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA3', from: '+16015559876', customParameters: {} }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Meridian, I want to cancel. Pat, this number.', last: true }));
  await new Promise((r) => setTimeout(r, 2200));
  assert.ok(got.find((m) => m.type === 'end'));
  ws.close();
  await new Promise((r) => setTimeout(r, 100));
  const log = readFileSync(path.join(logDir, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const msg = log.find((e) => e.type === 'callback' && e.callSid === 'CA3');
  assert.equal(msg.clubName, 'Meridian');
  assert.equal(msg.caller_name, 'Pat');
  const unavailable = JSON.stringify(llm.calls.at(-2).messages);
  assert.match(unavailable, /unavailable: nobody at Meridian/);
  const hang = await post('/voice/after-ai', { CallSid: 'CA3', SessionStatus: 'ended' });
  assert.match(hang, /<Hangup\/>/);
});

test('caller interrupts: partial reply kept, turns stay in order', async () => {
  script.push(
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Laurel is staffed Monday through Thursday from six in the morning until nine at night and on weekends too.' }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sunday is one to five.' }] },
  );
  const ws = new WebSocket(`ws://${base}/relay`);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CA4', from: '+16015559876', customParameters: {} }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Laurel hours?', last: true }));
  await new Promise((r) => setTimeout(r, 40));
  ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Laurel is', durationUntilInterruptMs: 400 }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Just Sunday.', last: true }));
  await new Promise((r) => setTimeout(r, 400));
  const msgs = llm.calls.at(-1).messages;
  const roles = msgs.map((m) => m.role).join(',');
  assert.equal(roles, 'user,assistant,user');
  assert.match(msgs[1].content[0].text, /\[interrupted by caller\]$/);
  ws.close();
});

test('website text extraction drops markup and form boilerplate', async () => {
  const { htmlToText } = await import('../src/website.js');
  const t = htmlToText('<html><script>x=1</script><nav>menu</nav><h1>LAUREL, MS</h1><p>$20&nbsp;DOWN</p><label>First Name</label><p>✓ 3 Pickle Ball Courts</p></html>');
  assert.match(t, /LAUREL, MS/);
  assert.match(t, /\$20 DOWN/);
  assert.doesNotMatch(t, /x=1|menu|First Name/);
});

test('AI leg listens for Spanish and English', async () => {
  const xml = await post('/voice/incoming', { CallSid: 'CA9', From: '+16015550123', To: '+16016749464' });
  assert.match(xml, /transcriptionLanguage="multi"/);
  assert.match(xml, /<Language code="es-US"/);
  assert.match(xml, /Hablamos español/);
});

test('send_text says unavailable while texting is off', async () => {
  const { Conversation } = await import('../src/brain.js');
  const l = fakeLlm([
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'send_text', input: { kind: 'join', club_id: 'laurel' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'You can join at f d gyms dot com.' }] },
  ]);
  const conv = new Conversation({ callSid: 'CA3', callerNumber: '+16015550123', llm: l });
  await conv.respond('text me the link');
  assert.match(JSON.stringify(l.calls[1].messages), /unavailable: texting is not turned on/);
});

test('Live 2 Lead is spelled for the voice as Liv', async () => {
  const { forSpeech } = await import('../src/relay.js');
  assert.equal(forSpeech('Our Live 2 Lead plan'), 'Our Liv 2 Lead plan');
  assert.equal(forSpeech('LIVE 2 LEAD'), 'Liv 2 LEAD');
  assert.equal(forSpeech('Do you live nearby?'), 'Do you live nearby?');
});
