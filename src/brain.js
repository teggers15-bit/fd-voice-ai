// Transport-agnostic conversation: Claude + tools. Both voice stacks (ConversationRelay and
// Media Streams + Deepgram) feed caller text in and stream spoken text out through this class.
import Anthropic from '@anthropic-ai/sdk';
import { config, knowledge } from './config.js';
import { isStaffed } from './hours.js';
import { staticSystemPrompt, dynamicContext, tools } from './prompt.js';
import { notify } from './notify.js';

let sharedClient;
function client() {
  sharedClient ??= new Anthropic();
  return sharedClient;
}

const STATIC_PROMPT = staticSystemPrompt();
const VALID_TOOLS = new Set(tools.map((t) => t.name));

export class Conversation {
  constructor({ callSid, callerNumber, presetClubId = null, mode = null, llm = null }) {
    this.callSid = callSid;
    this.callerNumber = callerNumber;
    this.llm = llm ?? client();
    this.messages = [];
    this.transcript = [];
    this.system = [
      { type: 'text', text: STATIC_PROMPT, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: dynamicContext({ callerNumber, presetClubId }) + (mode === 'transfer_failed'
        ? '\nThe caller just tried to reach a team member and nobody picked up. You already apologized and asked for their name. Take a message.'
        : '') },
    ];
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

    if (block.name === 'end_call') {
      return { result: 'Ending call.', action: { type: 'hangup', outcome: input.outcome } };
    }
    return { result: 'Unknown tool.', isError: true };
  }

  async finish(extra = {}) {
    await notify({ type: 'call_summary', callSid: this.callSid, callerId: this.callerNumber, transcript: this.transcript, ...extra });
  }
}
