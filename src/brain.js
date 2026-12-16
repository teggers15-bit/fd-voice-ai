// Transport-agnostic conversation: Claude + tools. Both voice stacks (ConversationRelay and
// Media Streams + Deepgram) feed caller text in and stream spoken text out through this class.
import Anthropic from '@anthropic-ai/sdk';
import { config, knowledge } from './config.js';
import { isStaffed } from './hours.js';
import { staticSystemPrompt, dynamicContext, tools } from './prompt.js';
import { notify } from './notify.js';
import { websiteSnapshot } from './website.js';
import { sendSms, smsReady, linkText } from './sms.js';

let sharedClient;
function client() {
  sharedClient ??= new Anthropic();
  return sharedClient;
}

const STATIC_PROMPT = staticSystemPrompt();
// The live website copy changes only when it is refreshed, so it caches between refreshes.
function websiteBlock() {
  const w = websiteSnapshot();
  const promos = w.promoText ? `\n\n## Marketing notes and promotions from the Fitness Depot team (live copy)\nThese are Fitness Depot's own promotion documents. Use them for specials running today only; ignore past and future ones. If they disagree with the website on a price, give the website figure.\n\n${w.promoText}` : '';
  if (!w.text) return '## fdgyms.com\nThe website copy is not available right now. Answer only from the information above.' + promos;
  if (false) return '## fdgyms.com\nThe website copy is not available right now. Answer only from the information above.';
  return `## fdgyms.com pages (live copy, read ${w.fetchedAt.toISOString().slice(0, 16)} UTC)\nThis is Fitness Depot's own public website. Use it for amenities, current specials, membership prices and club details. Desk hours for the staffed-now logic come from the Clubs section above; if a page shows different desk hours, say the hours from the Clubs section and suggest checking the club's page. On the club pages, when two joining fees appear back to back (for example "$50 JOINING FEE" then "$20 JOINING FEE"), the first is the regular price shown crossed out and the second is the current special price; quote the special.\n\n${w.text}${promos}`;
}

const GPT_LIVE_NOTE = 'How this call works: a separate voice assistant talks with the caller and hands each real question to you. It speaks your reply in its own words, so keep replies short, plain and complete, and state every number, price, time and name exactly. Each turn you get what the caller said since your last reply, and sometimes what the voice assistant said in between. Transcripts can have small errors; read them sensibly.';

const VALID_TOOLS = new Set(tools.map((t) => t.name));

export class Conversation {
  constructor({ callSid, callerNumber, callerCity = '', presetClubId = null, mode = null, llm = null, engine = 'relay' }) {
    this.callSid = callSid;
    this.callerNumber = callerNumber;
    this.callerCity = callerCity;
    this.llm = llm ?? client();
    this.isTestLlm = Boolean(llm);
    this.messages = [];
    this.transcript = [];
    this.system = [
      { type: 'text', text: STATIC_PROMPT, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: websiteBlock(), cache_control: { type: 'ephemeral' } },
      { type: 'text', text: dynamicContext({ callerNumber, callerCity, presetClubId }) + (mode === 'transfer_failed'
        ? '\nThe caller just tried to reach a team member and nobody picked up. You already apologized and asked for their name. Take a message.'
        : '') + (engine === 'gpt-live' ? `\n${GPT_LIVE_NOTE}` : '') },
    ];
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
      await notify({ type: input.kind, callSid: this.callSid, callerId: this.callerNumber, ...input,
        clubName: knowledge.clubs[input.club_id]?.name ?? 'Unknown club' });
      return { result: 'Saved. The team will get it.' };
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
    await notify({ type: 'call_summary', callSid: this.callSid, callerId: this.callerNumber, transcript: this.transcript, ...extra });
  }
}
