// Transport-agnostic conversation: Claude + tools. Both voice stacks (ConversationRelay and
// Media Streams + Deepgram) feed caller text in and stream spoken text out through this class.
import Anthropic from '@anthropic-ai/sdk';
import { config, knowledge } from './config.js';
import { isStaffed } from './hours.js';
import { staticSystemPrompt, dynamicContext, tools } from './prompt.js';
import { notify } from './notify.js';
import { websiteSnapshot } from './website.js';
import { sendSms, smsReady, linkText } from './sms.js';
import {
  trainonReady, trainonIsStaging, trainonBlock, trainonClubId, lookupCaller, callerContext, createLead, bookTour,
  classSchedule, courtSlots, tourSlots, bookClass, bookCourt, clubForCourt,
} from './trainon.js';

let sharedClient;
function client() {
  sharedClient ??= new Anthropic();
  return sharedClient;
}

const STATIC_PROMPT = staticSystemPrompt();
// The live website copy changes only when it is refreshed, so it caches between refreshes.
function websiteBlock() {
  const w = websiteSnapshot();
  const promos = '';
  if (!w.text) return [trainonBlock(), '## fdgyms.com\nThe website copy is not available right now. Answer only from the information above.'].filter(Boolean).join('\n\n') + promos;
  const tr = trainonBlock();
  return `${tr ? tr + '\n\n' : ''}## fdgyms.com pages (live copy, read ${w.fetchedAt.toISOString().slice(0, 16)} UTC)\nThis is Fitness Depot's own public website. Use it for amenities, current specials, membership prices and club details. Desk hours come only from the call context; if a page shows different desk hours, ignore the page's. On the club pages, when two joining fees appear back to back (for example "$50 JOINING FEE" then "$20 JOINING FEE"), the first is the regular price shown crossed out and the second is the current special price; quote the special.\n\n${w.text}${promos}`;
}

const GPT_LIVE_NOTE = 'How this call works: a separate voice assistant talks with the caller and hands each real question to you. It speaks your reply in its own words, so keep replies short, plain and complete, and state every number, price, time and name exactly. Each turn you get what the caller said since your last reply, and sometimes what the voice assistant said in between. Transcripts can have small errors; read them sensibly.';

const STAGING_NOTE = () => (trainonIsStaging()
  ? " This is TrainOn's test system: tell the caller plainly it was a test booking that the club won't see, and offer to take a real tour request with take_message."
  : '');

const VALID_TOOLS = new Set(tools.map((t) => t.name));

const CALL_TAG_SCHEMA = {
  type: 'object',
  properties: {
    call_type: { type: 'string', enum: ['sales', 'tour', 'billing', 'member_help', 'general', 'other'] },
    club_id: { type: 'string', enum: [...Object.keys(knowledge.clubs), 'unknown'] },
    is_member: { type: 'string', enum: ['member', 'non_member', 'unknown'] },
    outcome: { type: 'string', description: 'One short line: how the call ended (joined link sent, tour booked, message taken, answered, transferred).' },
  },
  required: ['call_type', 'club_id', 'is_member', 'outcome'],
  additionalProperties: false,
};

export class Conversation {
  constructor({ callSid, callerNumber, callerCity = '', presetClubId = null, mode = null, llm = null, engine = 'relay' }) {
    this.callSid = callSid;
    this.callerNumber = callerNumber;
    this.callerCity = callerCity;
    this.llm = llm ?? client();
    this.isTestLlm = Boolean(llm);
    this.messages = [];
    this.transcript = [];
    this.toolsUsed = [];
    this.system = [
      { type: 'text', text: STATIC_PROMPT, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: websiteBlock(), cache_control: { type: 'ephemeral' } },
      { type: 'text', text: dynamicContext({ callerNumber, callerCity, presetClubId }) + (mode === 'transfer_failed'
        ? '\nThe caller just tried to reach a team member and nobody picked up. You already apologized and asked for their name. Take a message.'
        : '') + (engine === 'gpt-live' ? `\n${GPT_LIVE_NOTE}` : '') },
    ];
    // Look the caller up in TrainOn while the greeting plays; the answer joins the call context
    // before Claude's first turn. Only person ids from this lookup can be booked for.
    this.knownPeople = new Map();
    this.callerLookup = trainonReady() && callerNumber ? lookupCaller(callerNumber) : null;
  }

  async #addCallerContext() {
    if (!this.callerLookup) return;
    const lookup = this.callerLookup;
    this.callerLookup = null;
    const people = await lookup;
    for (const p of people) this.knownPeople.set(p.id, p);
    this.system[2] = { ...this.system[2], text: `${this.system[2].text}\n${callerContext(people)}` };
    console.log('TRAINON_CALLER', JSON.stringify({ callSid: this.callSid, matches: people.length, types: people.map((p) => p.type) }));
  }

  // Load the prompt cache while the greeting plays, so the caller's first answer isn't slow.
  // Without this the first turn waits ~4 s to read the full prompt; later turns take under 1 s.
  prewarm() {
    if (this.isTestLlm) return;
    const t0 = Date.now();
    this.llm.beta.messages.create({
      model: config.model,
      max_tokens: 1,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: config.effort },
      ...(config.thinking ? { thinking: { type: config.thinking } } : {}),
      system: this.system.slice(0, 2),
      tools,
      messages: [{ role: 'user', content: 'Warm-up. Reply with one word.' }],
    }).then((r) => console.log('PREWARM', JSON.stringify({ ms: Date.now() - t0, cacheRead: r.usage?.cache_read_input_tokens, cacheWrite: r.usage?.cache_creation_input_tokens })))
      .catch((err) => console.error('prewarm failed', err.message));
  }

  // Run one caller turn. onText(delta) is called for every spoken text chunk.
  // Returns { action } where action is null, {type:'transfer',...} or {type:'hangup',...}.
  async respond(callerText, { onText = () => {}, signal } = {}) {
    if (this.pendingCallerText) {
      callerText = `${this.pendingCallerText} ${callerText}`;
      this.pendingCallerText = null;
    }
    await this.#addCallerContext();
    this.messages.push({ role: 'user', content: callerText });
    this.transcript.push({ who: 'caller', text: callerText });

    for (let step = 0; step < 4; step++) {
      let spoken = '';
      const stream = this.llm.beta.messages.stream({
        model: config.model,
        max_tokens: 2048,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: config.effort },
        ...(config.thinking ? { thinking: { type: config.thinking } } : {}),
        system: this.system,
        tools,
        messages: this.messages,
      }, { signal });
      stream.on('text', (delta) => { spoken += delta; onText(delta); });

      let msg;
      try {
        msg = await stream.finalMessage();
      } catch (err) {
        if (signal?.aborted) {
          // Caller talked over us. Keep only what was said so far, as plain text.
          this.#recordInterrupted(spoken);
          return { action: null, interrupted: true };
        }
        throw err;
      }

      if (spoken) this.transcript.push({ who: 'ai', text: spoken });
      if (msg.stop_reason === 'refusal') {
        this.messages.push({ role: 'assistant', content: msg.content.filter((b) => b.type === 'text' && b.text) });
        return { action: null };
      }
      // Keep the full assistant content (thinking blocks included) unchanged.
      this.messages.push({ role: 'assistant', content: msg.content });
      if (msg.stop_reason !== 'tool_use') return { action: null };

      const results = [];
      let action = null;
      for (const block of msg.content) {
        if (block.type !== 'tool_use') continue;
        const out = await this.#runTool(block);
        results.push({ type: 'tool_result', tool_use_id: block.id, content: out.result, ...(out.isError ? { is_error: true } : {}) });
        if (out.action) action = out.action;
      }
      this.messages.push({ role: 'user', content: results });
      if (action) return { action };
    }
    return { action: null };
  }

  #recordInterrupted(spoken) {
    if (spoken.trim()) {
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text: spoken + ' [interrupted by caller]' }] });
      this.transcript.push({ who: 'ai', text: spoken, interrupted: true });
    } else {
      // Nothing was said: drop the dangling user turn so the next turn merges cleanly.
      const last = this.messages.at(-1);
      if (last?.role === 'user' && typeof last.content === 'string') {
        this.messages.pop();
        this.transcript.pop();
        this.pendingCallerText = last.content;
      }
    }
  }

  async #runTool(block) {
    const input = block.input ?? {};
    if (!VALID_TOOLS.has(block.name)) return { result: 'Unknown tool.', isError: true };
    this.toolsUsed.push(block.name);

    if (block.name === 'transfer_call') {
      const club = knowledge.clubs[input.club_id];
      if (!club) return { result: 'Unknown club_id.', isError: true };
      const numbers = (club.transferNumbers || []).filter(Boolean);
      if (!numbers.length || !isStaffed(club, knowledge.timezone)) {
        return { result: `unavailable: nobody at ${club.name} can take a live transfer right now. Tell the caller and take a message instead.` };
      }
      return {
        result: 'Transferring now.',
        action: { type: 'transfer', clubId: input.club_id, reason: input.reason, summary: input.summary, numbers },
      };
    }

    if (block.name === 'take_message') {
      // Save new callers as TrainOn leads too (an existing person is matched, never changed).
      let lead = null;
      if (trainonClubId(input.club_id) && input.callback_number) {
        lead = await createLead({ clubId: input.club_id, name: input.caller_name, phone: input.callback_number });
      }
      await notify({ type: input.kind, callSid: this.callSid, callerId: this.callerNumber, ...input,
        clubName: knowledge.clubs[input.club_id]?.name ?? 'Unknown club',
        ...(lead ? { trainonClientId: lead.clientId ?? null, trainonError: lead.error ?? null } : {}) });
      return { result: 'Saved. The team will get it.' };
    }

    if (block.name === 'check_schedule') {
      const out = input.kind === 'classes' ? await classSchedule(input.club_id)
        : input.kind === 'tours' ? await tourSlots(input.club_id, input.date)
          : await courtSlots(input.club_id, input.date);
      if (out.error) return { result: `unavailable: ${out.error}. Don't guess a schedule; offer a tour or take a message.` };
      return { result: out.lines.length ? out.lines.join('\n') : 'Nothing open in that window.' };
    }

    if (block.name === 'book_tour') {
      const club = knowledge.clubs[input.club_id];
      const clubName = club?.name ?? 'the club';
      // No set time: tours don't need an appointment. Save the planned visit day on the lead in TrainOn.
      const saveVisit = async (why) => {
        const day = /^\d{4}-\d{2}-\d{2}$/.test(input.visit_date) ? input.visit_date : (input.start_time || '').slice(0, 10);
        const label = day ? new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }) : 'soon';
        const m = /T(\d{2}):(\d{2})/.exec(input.start_time || '');
        const hhmm = m ? `${(+m[1] % 12) || 12}:${m[2]} ${+m[1] < 12 ? 'AM' : 'PM'}` : '';
        const note = `tour visit planned ${label}${hhmm ? ` around ${hhmm}` : ', no set time'}`;
        const lead = await createLead({ clubId: input.club_id, name: input.caller_name, phone: this.callerNumber, note });
        if (lead.error) return { result: `not saved: ${lead.error}. Take a tour request with take_message instead.` };
        await notify({ type: 'tour_visit_planned', callSid: this.callSid, callerId: this.callerNumber, club_id: input.club_id,
          clubName, caller_name: input.caller_name, visit: note, trainonClientId: lead.clientId, reason: why });
        return { result: `saved: the ${clubName} team knows ${input.caller_name || 'they'} plan to stop by ${label}${hhmm ? ` around ${hhmm}` : ''}. Tell them they're welcome any time during desk hours that day, and the team will be ready for them.${STAGING_NOTE()}` };
      };
      if (!input.start_time) return saveVisit('no set time');
      const when = tourTimeProblem(club, input.start_time);
      if (when) return { result: `not booked: ${when}` };
      let clientId = input.person_id && this.knownPeople.has(input.person_id) ? input.person_id : null;
      if (!clientId) {
        const lead = await createLead({ clubId: input.club_id, name: input.caller_name, phone: this.callerNumber });
        if (lead.error) return { result: `not booked: ${lead.error}. Take a tour request with take_message instead.` };
        clientId = lead.clientId;
      }
      const tour = await bookTour({ clubId: input.club_id, clientId, startLocal: input.start_time });
      if (tour.error) {
        // Someone else already has that time: more than one tour at once is fine, so save the visit instead.
        if (tour.status === 409) return saveVisit('host already has a tour then');
        const why = tour.status === 422 ? `${tour.error} (outside staffed hours, no host, or in the past)` : tour.error;
        return { result: `not booked: ${why}. Offer another time during desk hours, or take a tour request with take_message.` };
      }
      await notify({ type: 'tour_booked', callSid: this.callSid, callerId: this.callerNumber, club_id: input.club_id,
        clubName, caller_name: input.caller_name, start: tour.startAt || input.start_time,
        trainonClientId: clientId, tourId: tour.tourId });
      return { result: `booked for ${input.start_time.replace('T', ' at ')} at ${clubName}.${STAGING_NOTE()}` };
    }

    if (block.name === 'book_spot') {
      let clientId = this.knownPeople.has(input.person_id) ? input.person_id : null;
      if (!clientId && input.kind === 'class') {
        return { result: 'not booked: a class spot can only be booked for the person on file for this phone number. Offer a tour or the join link instead.' };
      }
      if (!clientId) {
        const clubId = clubForCourt(input.court_id);
        if (!clubId) return { result: 'not booked: unknown court. Use a court_id from check_schedule.' };
        if (!input.caller_name?.trim()) return { result: "not booked: ask for the caller's first and last name first." };
        const lead = await createLead({ clubId, name: input.caller_name, phone: this.callerNumber });
        if (lead.error) return { result: `not booked: ${lead.error}. Take a message instead.` };
        clientId = lead.clientId;
      }
      const out = input.kind === 'class'
        ? await bookClass({ classId: input.class_id, clientId })
        : await bookCourt({ courtId: input.court_id, clientId, startTime: input.start_time, endTime: input.end_time });
      if (out.error) return { result: `not booked: ${out.error}` };
      await notify({ type: `${input.kind}_booked`, callSid: this.callSid, callerId: this.callerNumber, ...input, reservationId: out.reservationId });
      return { result: (out.already ? 'They were already booked in that class.' : 'booked.') + STAGING_NOTE() };
    }

    if (block.name === 'send_text') {
      if (!smsReady()) return { result: 'unavailable: texting is not turned on yet. Give the website out loud instead.' };
      if (!this.callerNumber || !/^\+1\d{10}$/.test(this.callerNumber)) return { result: 'unavailable: no textable caller number. Give the website out loud.' };
      const body = linkText(input.kind, input.club_id);
      try {
        const sid = await sendSms(this.callerNumber, body);
        await notify({ type: 'text_sent', callSid: this.callSid, callerId: this.callerNumber, kind: input.kind, club_id: input.club_id, sid });
        return { result: 'Sent.' };
      } catch (err) {
        return { result: `unavailable: the text did not go through (${err.message}). Give the website out loud.` };
      }
    }

    if (block.name === 'end_call') {
      return { result: 'Ending call.', action: { type: 'hangup', outcome: input.outcome } };
    }
    return { result: 'Unknown tool.', isError: true };
  }

  async finish(extra = {}) {
    if (this.finished) return;
    this.finished = true;
    const tags = await this.classify();
    await notify({ type: 'call_summary', callSid: this.callSid, callerId: this.callerNumber, toolsUsed: [...new Set(this.toolsUsed)],
      ...tags, transcript: this.transcript, ...extra });
  }

  // Tag the finished call for the weekly report: what it was about and which club. A small, cheap model call.
  async classify() {
    const said = this.transcript.map((l) => `${l.who === 'caller' ? 'Caller' : 'Lily'}: ${l.text}`).join('\n').slice(0, 12000);
    if (!said.includes('Caller:') || this.isTestLlm) return { callType: said ? 'other' : 'no_conversation', clubId: 'unknown' };
    try {
      const res = await this.llm.messages.create({
        model: config.classifyModel,
        max_tokens: 400,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: CALL_TAG_SCHEMA } },
        messages: [{ role: 'user', content: `Tag this Fitness Depot phone call for a weekly report.\n\ncall_type: sales (a non-member asking about joining, prices, specials), tour (wants to see a club or booked a tour), billing (charges, payments, cancel, freeze, account), member_help (a member's app, door, amenities, bookings, other questions), general (hours, address, jobs, anything else), other (wrong number, spam, hang-up).\nclub_id: one of ${Object.keys(knowledge.clubs).join(', ')}, or unknown.\nTools Lily used: ${[...new Set(this.toolsUsed)].join(', ') || 'none'}.\n\n${said}` }],
      });
      const text = res.content.find((b) => b.type === 'text')?.text;
      const tag = JSON.parse(text);
      return { callType: tag.call_type, clubId: tag.club_id, outcome: tag.outcome, isMember: tag.is_member };
    } catch (err) {
      console.error('classify failed', err.message);
      return { callType: 'unclassified', clubId: 'unknown' };
    }
  }
}

// Tours are 30 minutes inside the club's staffed hours, and never in the past.
export function tourTimeProblem(club, startLocal, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(startLocal || '');
  if (!club || !m) return 'start_time must look like 2026-12-23T16:00.';
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()];
  const start = `${m[4]}:${m[5]}`;
  const endMin = +m[4] * 60 + +m[5] + 30;
  const end = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
  const w = club.staffedHours?.[day];
  if (!w || start < w[0] || end > w[1]) return `that's outside ${club.name}'s staffed hours. Offer a time when the desk is staffed.`;
  const nowLocal = new Intl.DateTimeFormat('sv-SE', { timeZone: knowledge.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).replace(' ', 'T');
  if (startLocal.slice(0, 16) <= nowLocal) return 'that time has already passed. Offer a later time.';
  return null;
}
