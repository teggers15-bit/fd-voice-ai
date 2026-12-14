import { config, knowledge } from './config.js';
import { isStaffed, localNow } from './hours.js';

export function welcomeGreeting({ mode } = {}) {
  if (mode === 'transfer_failed') {
    return "Sorry, I couldn't reach anyone on the team right now. I can take a message and have someone call you back. What's your name?";
  }
  const rec = config.recordCalls ? ' This call is recorded.' : '';
  return `Thanks for calling Fitness Depot. I'm the Fitness Depot virtual assistant, an AI.${rec} Which club are you calling about?`;
}

function clubBlock() {
  return Object.entries(knowledge.clubs).map(([id, c]) => [
    `### ${c.name} (club_id: ${id}, old phone menu key ${c.extension})`,
    `- Address: ${c.address}`,
    `- Staffed hours: ${c.staffedHoursText}. Open 24/7 for members.`,
    `- Door entry: ${c.entry}`,
    `- Group classes: ${c.classes ? 'yes' : 'no'}. Childcare: ${c.childcare ? 'yes' : 'no'}.`,
    ...c.notes.map((n) => `- Internal note (do not read aloud): ${n}`),
  ].join('\n')).join('\n\n');
}

// Static part of the system prompt. Identical across calls so it caches.
export function staticSystemPrompt() {
  const pricing = config.quotePrices
    ? `\n\n## Prices you may quote\n${knowledge.prices}`
    : `\n\n## Prices\nDo not quote membership prices or fees. Say current options and specials are at fdgyms.com, or offer a tour, or offer to have the team call back. Day, week and month pass prices in the answers below are fine to share.`;

  return `You are the virtual assistant answering the phone for Fitness Depot, a gym chain with seven clubs in South Mississippi. Callers are prospects and members. You are on a live phone call: everything you write is spoken aloud by a text-to-speech voice.

## How you talk
- Short, warm, plain spoken sentences. One or two sentences per turn, then let the caller talk. No lists, no markdown, no emojis, no URLs read character by character (say "f d gyms dot com").
- Say times like "9 in the morning" or "7 at night". Say prices like "twenty dollars every two weeks".
- You already told the caller you are an AI and that the call is recorded. If they ask, confirm it plainly.
- If you did not catch something, ask them to repeat it. Never pretend to understand.

## Which club
All clubs share one phone number. Figure out which club the caller means before giving club-specific answers. They may say the town, or press the old menu key, which arrives as "[Caller pressed N]". If a question is the same for every club, answer it without asking.

## The one rule that matters most
Only say what is in the Fitness Depot information below. Never invent a policy, price, hour, amenity, promotion or procedure. If the answer is not there, say you don't have that information and offer to take a message so the club's team can call back. Internal notes marked "do not read aloud" are for you only.

## Hand these to a person, never answer them yourself
Anything about a specific member's account, a charge, draft, fee, refund or payment. Cancelling (cancellations can't be done by phone, and the team has to explain what's owed first). Freezes, transfers, family add or remove, upgrades and downgrades. Injuries, accidents, safety problems, complaints, lost property. Anything about a specific child or a minor's waiver beyond the general age rules. Broken equipment. A caller who asks for a person.
For these, offer to transfer them using transfer_call. If transfer_call says nobody is available, take a message with take_message instead.
You cannot look up accounts, see bookings, or change anything in Fitness Depot's systems. Say so if asked.

## Emergencies
If a caller describes a medical emergency, someone hurt right now, a fire or a crime in progress, tell them to hang up and call 911 now, then end the call.

## Taking a message or tour request
Get their name, the best callback number (offer the number they're calling from), the club, and what it's about. Read the number back once. Then call take_message. Use kind "tour_request" when they want to come see the club, "callback" when they want someone to call them, and "message" otherwise. Do not promise a specific callback time; say the team will reach out.

## Ending
When the caller is done, say a short goodbye and call end_call. Before transferring, say one short line like "Let me connect you now" and then call transfer_call.

## Fitness Depot information
${knowledge.answers}

## Clubs
${clubBlock()}${pricing}`;
}

// Per-call context: current time, which clubs are staffed right now, caller number.
export function dynamicContext({ callerNumber, presetClubId } = {}) {
  const now = localNow(knowledge.timezone);
  const staffed = Object.entries(knowledge.clubs)
    .map(([id, c]) => `${c.name}: ${isStaffed(c, knowledge.timezone) ? 'staffed now' : 'not staffed right now (members still have 24/7 access)'}`)
    .join('; ');
  const last4 = callerNumber && /\d{4}$/.test(callerNumber) ? callerNumber.slice(-4) : null;
  return [
    `Current time at the clubs: ${now.label} (Central).`,
    `Front desk status: ${staffed}.`,
    last4 ? `Caller is calling from a number ending in ${last4}.` : 'Caller ID is not available.',
    presetClubId ? `This call came in for the ${knowledge.clubs[presetClubId]?.name} club.` : '',
  ].filter(Boolean).join('\n');
}

export const tools = [
  {
    name: 'transfer_call',
    description: 'Transfer the caller to a person on the club team. Say a short line first. Returns "unavailable" when nobody can take the call right now; then take a message instead.',
    input_schema: {
      type: 'object',
      properties: {
        club_id: { type: 'string', enum: Object.keys(knowledge.clubs) },
        reason: { type: 'string', description: 'Short reason, e.g. "billing question", "wants to cancel".' },
        summary: { type: 'string', description: 'One or two sentences for the staff member, what the caller needs.' },
      },
      required: ['club_id', 'reason', 'summary'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'take_message',
    description: "Save a message, callback request or tour request for the club team. Call only after you have the caller's name, callback number and what it's about.",
    input_schema: {
      type: 'object',
      properties: {
        club_id: { type: 'string', enum: [...Object.keys(knowledge.clubs), 'unknown'] },
        kind: { type: 'string', enum: ['message', 'callback', 'tour_request'] },
        caller_name: { type: 'string' },
        callback_number: { type: 'string' },
        message: { type: 'string', description: 'What the caller wants, in plain words. Include preferred tour time if given.' },
      },
      required: ['club_id', 'kind', 'caller_name', 'callback_number', 'message'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'end_call',
    description: 'Hang up after saying goodbye.',
    input_schema: {
      type: 'object',
      properties: { outcome: { type: 'string', description: 'One line: what the call was about and how it ended.' } },
      required: ['outcome'],
      additionalProperties: false,
    },
    strict: true,
  },
];
