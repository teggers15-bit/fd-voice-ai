// TrainOn Partner API integration, against a fake TrainOn server (shapes from the Dec 19 2026 docs).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.TRAINON_API_KEY = 'test-key';
process.env.LOG_DIR = mkdtempSync(path.join(tmpdir(), 'fdtrainon-'));
process.env.PUBLIC_BASE_URL = 'https://voice.example.com';

const { knowledge } = await import('../src/config.js');
const tr = await import('../src/trainon.js');
const { tools, staticSystemPrompt, dynamicContext } = await import('../src/prompt.js');
const { Conversation, tourTimeProblem } = await import('../src/brain.js');

const ok = (data, statusCode = 200) => ({ statusCode, message: 'OK', data, pagination: null, error: null });
const requests = [];
const routes = {
  'GET /clubs': () => ok([
    { id: 'tc-laurel', name: 'Fitness Depot Laurel', comingSoon: false, timezone: 'America/Chicago', open24Hours: true,
      staffedHours: [{ day: 'MONDAY', open: [{ start: '07:00', end: '20:00' }] }, { day: 'SUNDAY', open: [] }] },
    { id: 'tc-wiggins', name: 'Fitness Depot Wiggins', comingSoon: false, staffedHours: [] },
    { id: 'tc-new', name: 'Fitness Depot Hattiesburg', comingSoon: true, staffedHours: [] },
  ]),
  'GET /clubs/tc-laurel/plans': () => ok([{ id: 'p1', name: 'Live 2 Lead', type: 'STANDARD', billingType: 'RECURRING', billingFrequency: 'BI_WEEKLY', dues: '21.99', enrollmentFee: '50.00', annualFee: null, dueToday: '71.99', memberLimit: 1 }]),
  'GET /clubs/tc-laurel/courts': () => ok([{ id: 'court1', name: 'Pickleball Court 1', sessionMinutes: 60, feePerHour: null, activities: [{ id: 'a1', name: 'Pickleball' }] }]),
  'GET /clubs/tc-wiggins/plans': () => ok([]),
  'GET /clubs/tc-wiggins/courts': () => ok([]),
  'GET /members': (url) => ok(url.searchParams.get('phone') === '+16015550101'
    ? [{ id: 'm1', firstName: 'Jane', lastName: 'Doe', type: 'member', banned: false, club: { id: 'tc-laurel', name: 'Fitness Depot Laurel' },
      membership: { plan: 'Live 2 Lead', planType: 'STANDARD', status: 'ACTIVE', statusLabel: 'Active' } }]
    : []),
  'POST /leads': () => [201, ok({ clientId: 'lead9', locationId: 'tc-laurel', created: true, matchedBy: null, isProspect: true }, 201)],
  'POST /tours': (url, body) => body.startTime.includes('T17:00') ? [409, { statusCode: 409, message: 'Host is busy', data: null, error: 'Conflict' }] : [201, ok({ tourId: 't1', locationId: body.locationId, startAt: body.startTime, endAt: body.startTime, hostId: 'h1' }, 201)],
  'GET /courts/court1/availability': () => ok({ courtId: 'court1', date: '2026-12-23', closedReason: null,
    slots: [{ startAt: '2026-12-23T18:00:00-06:00', endAt: '2026-12-23T19:00:00-06:00', label: '06:00 PM – 07:00 PM', available: true },
      { startAt: '2026-12-23T19:00:00-06:00', endAt: '2026-12-23T20:00:00-06:00', label: '07:00 PM – 08:00 PM', available: false }] }),
  'GET /clubs/tc-laurel/tour-slots': () => ok({ locationId: 'tc-laurel', date: '2027-12-27', timezone: 'America/Chicago', minutes: 30, hostId: 'h1', closedReason: null,
    slots: [{ startAt: '2027-12-27T16:00:00.000Z', endAt: '2027-12-27T16:30:00.000Z', label: '10:00 AM', available: true },
      { startAt: '2027-12-27T16:30:00.000Z', endAt: '2027-12-27T17:00:00.000Z', label: '10:30 AM', available: false }] }),
  'POST /bookings/courts': () => [201, ok({ reservationId: 'r1' }, 201)],
};

tr.setTrainonFetch(async (url, opts) => {
  const u = new URL(url);
  const p = u.pathname.replace('/api/v1/third-party', '');
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method: opts.method, path: p, query: Object.fromEntries(u.searchParams), body, key: opts.headers['X-Api-Key'] });
  const handler = routes[`${opts.method} ${p}`];
  if (!handler) return new Response(JSON.stringify({ statusCode: 404, message: 'Not found', data: null }), { status: 404 });
  let out = handler(u, body);
  let status = 200;
  if (Array.isArray(out)) [status, out] = out;
  return new Response(JSON.stringify(out), { status, headers: { 'content-type': 'application/json' } });
});

before(async () => { await tr.refreshTrainon(); });

test('maps TrainOn clubs to ours by name and skips coming-soon clubs', () => {
  assert.deepEqual(tr.trainonSnapshot().byOurId, { laurel: 'tc-laurel', wiggins: 'tc-wiggins' });
  assert.equal(requests[0].key, 'test-key');
});

test('TrainOn desk hours replace the static ones and show up with plans and courts', () => {
  assert.deepEqual(knowledge.clubs.laurel.staffedHours, { mon: ['07:00', '20:00'] });
  const block = tr.trainonBlock();
  assert.match(block, /Laurel \(club_id: laurel\)/);
  assert.match(block, /Live 2 Lead \(standard\): \$21\.99 bi weekly, enrollment fee \$50\.00, due at sign-up \$71\.99/);
  assert.match(block, /Pickleball Court 1 \(Pickleball\), 60-minute sessions/);
});

test('desk hours in the call context come from TrainOn and override every other source', () => {
  const ctx = dynamicContext({});
  assert.match(ctx, /Laurel: Monday 7 AM to 8 PM, Tuesday closed/);
  assert.doesNotMatch(staticSystemPrompt(), /Monday through Thursday 6 AM to 9 PM/);
});

test('a TrainOn club with no desk hours keeps its website desk hours, and gets tour times from them', () => {
  // Fake TrainOn: Laurel has hours, Wiggins has none, so Wiggins keeps fdgyms.com's desk hours (clubs.json).
  assert.deepEqual(tr.trainonSnapshot().assumedHours, { wiggins: 'website' });
  assert.deepEqual(knowledge.clubs.wiggins.staffedHours.mon, ['06:00', '21:00']);
  assert.deepEqual(knowledge.clubs.wiggins.staffedHours.fri, ['06:00', '17:00']);
  assert.match(knowledge.clubs.wiggins.staffedHoursText, /Friday 6 AM to 5 PM/);
  assert.match(knowledge.clubs.laurel.staffedHoursText, /Friday 6 AM to 5 PM/);
  assert.deepEqual(knowledge.clubs.wiggins.staffedHours.sat, ['08:00', '14:00']);
  const line = tr.assumedTourSlots('wiggins', '2027-12-27', new Date('2026-12-29T12:00:00Z'));
  assert.match(line, /6:00 AM \[start_time 2027-12-27T06:00\]/);
  assert.match(line, /8:30 PM \[start_time 2027-12-27T20:30\]$/);
  assert.match(tr.assumedTourSlots('wiggins', '2028-01-02'), /^Open tour times on 2028-01-02 .*: 1:00 PM \[start_time 2028-01-02T13:00\]/);
});

test('local club time converts to ISO with the right Central offset', () => {
  assert.equal(tr.localToIso('2026-12-23T16:00'), '2026-12-23T16:00:00-06:00');
  assert.equal(tr.localToIso('2027-07-01T09:30'), '2027-07-01T09:30:00-05:00');
  assert.equal(tr.localToIso('tomorrow'), null);
});

test('booking tools and prompt rules are on once a key is set', () => {
  const names = tools.map((t) => t.name);
  for (const n of ['check_schedule', 'book_tour', 'book_spot']) assert.ok(names.includes(n), n);
  const p = staticSystemPrompt();
  assert.match(p, /Booking a tour, class or court/);
  assert.match(p, /Only say the tour is booked or saved after book_tour says so/);
});

function scriptedLlm(script) {
  const calls = [];
  return {
    calls,
    beta: { messages: { stream(params) {
      calls.push(structuredClone(params));
      const reply = script.shift();
      return { on() { return this; }, async finalMessage() { return reply; } };
    } } },
  };
}
const toolUse = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `tu_${name}`, name, input }] });
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

test('a known caller is described to the assistant before its first turn, without account details to read out', async () => {
  const llm = scriptedLlm([say('Hi, am I speaking with Jane?')]);
  const conv = new Conversation({ callSid: 'CA1', callerNumber: '+16015550101', llm });
  await conv.respond('Hi there');
  const ctx = llm.calls[0].system[2].text;
  assert.match(ctx, /Jane D\. \(member at Laurel; Live 2 Lead, Active\) \[person_id m1\]/);
  assert.match(ctx, /Never read out someone's plan, status or account details/);
});

test('book_tour saves a new caller as a lead, then books the tour at the club', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('book_tour', { club_id: 'laurel', caller_name: 'Sam Smith', start_time: '2027-12-27T16:00', person_id: '' }),
    say("You're all set for Wednesday at 4."),
  ]);
  const conv = new Conversation({ callSid: 'CA2', callerNumber: '+16015550199', llm });
  await conv.respond('Book me a tour Wednesday at 4 at Laurel. Sam Smith.');
  const lead = requests.find((r) => r.path === '/leads');
  assert.deepEqual(lead.body, { locationId: 'tc-laurel', firstName: 'Sam', lastName: 'Smith', phone: '+16015550199', source: 'Phone call (AI assistant)' });
  const tour = requests.find((r) => r.path === '/tours');
  assert.deepEqual(tour.body, { clientId: 'lead9', locationId: 'tc-laurel', startTime: '2027-12-27T16:00:00-06:00' });
  const result = llm.calls[1].messages.at(-1).content[0];
  assert.match(result.content, /^booked for 2027-12-27 at 16:00 at Laurel/);
});

test('book_tour with no time saves the planned visit day on the TrainOn lead', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('book_tour', { club_id: 'laurel', caller_name: 'Sam Smith', start_time: '', visit_date: '2027-12-27', person_id: '' }),
    say('See you Monday!'),
  ]);
  const conv = new Conversation({ callSid: 'CA2b', callerNumber: '+16015550199', llm });
  await conv.respond("I'll just stop by Monday.");
  const lead = requests.find((r) => r.path === '/leads');
  assert.equal(lead.body.source, 'Phone call (AI assistant): tour visit planned Monday, December 27, no set time');
  assert.ok(!requests.some((r) => r.path === '/tours'));
  assert.match(llm.calls[1].messages.at(-1).content[0].content, /^saved: the Laurel team knows Sam Smith plan to stop by Monday, December 27/);
});

test('book_tour at a time the host already has still saves the visit', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('book_tour', { club_id: 'laurel', caller_name: 'Sam Smith', start_time: '2027-12-27T17:00', visit_date: '2027-12-27', person_id: '' }),
    say('See you then!'),
  ]);
  const conv = new Conversation({ callSid: 'CA2c', callerNumber: '+16015550199', llm });
  await conv.respond('Monday at 5 please.');
  const leads = requests.filter((r) => r.path === '/leads');
  assert.equal(leads.at(-1).body.source, 'Phone call (AI assistant): tour visit planned Monday, December 27 around 5:00 PM');
  assert.match(llm.calls[1].messages.at(-1).content[0].content, /^saved: .* around 5:00 PM/);
});

test('book_tour on a club that is not on TrainOn falls back to a tour request', async () => {
  const llm = scriptedLlm([
    toolUse('book_tour', { club_id: 'columbia', caller_name: 'Sam Smith', start_time: '2027-12-27T16:00', person_id: '' }),
    say('Let me take a tour request instead.'),
  ]);
  const conv = new Conversation({ callSid: 'CA3', callerNumber: '+16015550199', llm });
  await conv.respond('Tour at Columbia please');
  assert.match(llm.calls[1].messages.at(-1).content[0].content, /not booked: that club is not on TrainOn yet\. Take a tour request/);
});

test('court openings come from TrainOn, and only the confirmed person on file can be booked', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('check_schedule', { kind: 'courts', club_id: 'laurel', date: '2026-12-23' }),
    toolUse('book_spot', { kind: 'class', person_id: 'someone-else', caller_name: '', class_id: 'c1', court_id: 'court1', start_time: '2026-12-23T18:00:00-06:00', end_time: '2026-12-23T19:00:00-06:00' }),
    toolUse('book_spot', { kind: 'court', person_id: 'm1', caller_name: 'Jane Doe', class_id: '', court_id: 'court1', start_time: '2026-12-23T18:00:00-06:00', end_time: '2026-12-23T19:00:00-06:00' }),
    say('Booked, Court 1 at 6.'),
  ]);
  const conv = new Conversation({ callSid: 'CA4', callerNumber: '+16015550101', llm });
  await conv.respond('Can I get a pickleball court tomorrow evening?');
  const results = llm.calls.slice(1).map((c) => c.messages.at(-1).content[0].content);
  assert.match(results[0], /Pickleball Court 1 \[court_id court1\]: 06:00 PM – 07:00 PM \[start 2026-12-23T18:00:00-06:00/);
  assert.doesNotMatch(results[0], /07:00 PM – 08:00 PM/);
  assert.match(results[1], /class spot can only be booked for the person on file/);
  assert.match(results[2], /^booked\. This is TrainOn's test system/);
  assert.deepEqual(requests.filter((r) => r.path === '/bookings/courts').map((r) => r.body.clientId), ['m1']);
});

test('a message for a TrainOn club also saves the caller as a lead', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('take_message', { club_id: 'wiggins', kind: 'callback', caller_name: 'Ana', callback_number: '+16015550123', message: 'Wants pricing' }),
    say('Passed it along.'),
  ]);
  const conv = new Conversation({ callSid: 'CA5', callerNumber: '+16015550123', llm });
  await conv.respond('Call me back about pricing. Ana.');
  const lead = requests.find((r) => r.path === '/leads');
  assert.equal(lead.body.locationId, 'tc-wiggins');
  assert.equal(lead.body.firstName, 'Ana');
  assert.equal(lead.body.lastName, undefined);
});

test('a caller not on file can still book a court; they are saved as a lead first', async () => {
  requests.length = 0;
  const llm = scriptedLlm([
    toolUse('book_spot', { kind: 'court', person_id: '', caller_name: 'Tyler Test', class_id: '', court_id: 'court1', start_time: '2026-12-23T18:00:00-06:00', end_time: '2026-12-23T19:00:00-06:00' }),
    say('Booked.'),
  ]);
  const conv = new Conversation({ callSid: 'CA6', callerNumber: '+16015550177', llm });
  await conv.respond('Book court 1 at 6, Tyler Test');
  assert.equal(requests.find((r) => r.path === '/leads').body.locationId, 'tc-laurel');
  assert.equal(requests.find((r) => r.path === '/bookings/courts').body.clientId, 'lead9');
  assert.match(llm.calls[1].messages.at(-1).content[0].content, /^booked\./);
});

test('open tour times come from TrainOn with local start times ready to book', async () => {
  const out = await tr.tourSlots('laurel', '2027-12-27');
  assert.match(out.lines[0], /10:00 AM \[start_time 2027-12-27T10:00\]/);
  assert.doesNotMatch(out.lines[0], /10:30 AM/);
});

test('a slow or failing TrainOn never breaks the call', async () => {
  tr.setTrainonFetch(async () => { throw new Error('connect ECONNREFUSED'); });
  const res = await tr.trainon('GET', '/clubs');
  assert.equal(res.ok, false);
  assert.match(res.message, /ECONNREFUSED/);
  assert.deepEqual(await tr.lookupCaller('+16015550101'), []);
});

test('tours must fit in staffed hours and be in the future', () => {
  const club = { name: 'Laurel', staffedHours: { mon: ['07:00', '20:00'] } };
  const now = new Date('2026-12-22T18:00:00Z');
  assert.equal(tourTimeProblem(club, '2026-12-28T19:30', now), null);
  assert.match(tourTimeProblem(club, '2026-12-28T19:45', now), /outside Laurel's staffed hours/);
  assert.match(tourTimeProblem(club, '2026-12-29T10:00', now), /outside/);
  assert.match(tourTimeProblem(club, '2026-12-21T10:00', now), /already passed/);
});
