# Fitness Depot AI phone answering

Answers Fitness Depot's main line, (601) 345-3344, on the first ring. It's built on Twilio ConversationRelay, which handles speech recognition and the ElevenLabs voice, and Claude, which handles the conversation. One Twilio number covers all seven clubs. The assistant asks which club the caller means, or the caller can press the old menu key (Columbia 1, Ellisville 2, Meridian 3, Laurel 4, Picayune 5, McComb 6, Wiggins 7).

## How a call flows

1. A member dials FD's existing number. The phone company forwards every call to the Twilio number.
2. Twilio calls `POST /voice/incoming`. The server answers with ConversationRelay TwiML. The greeting says the caller is talking to an AI and that the call is recorded.
3. Each caller sentence comes over the `/relay` WebSocket. Claude answers using only `knowledge/`, and its words stream back to the voice as they are written.
4. Claude has three tools:
   - `transfer_call` rings the club's contacts in order, 18 seconds each. A whisper tells staff why the caller is on the line. If the club isn't staffed right now, or has no contacts on file, the tool tells Claude to take a message instead.
   - `take_message` saves a message, callback or tour request. It writes to `logs/calls.jsonl` and posts to `NOTIFY_WEBHOOK_URL`, so n8n can email or text the team.
   - `end_call` says goodbye and hangs up.
5. If nobody picks up a transfer, the call goes back to the AI, which takes a message.
6. Every call ends with a `call_summary` event that carries the full transcript, and a `recording` event when the recording is ready.

Guardrails in the prompt (`src/prompt.js`):
- The assistant never invents policy, prices, hours or promotions.
- Account, billing, cancel, freeze and transfer questions go to staff, along with injuries, complaints, specific minors and broken equipment.
- A caller describing an emergency is told to hang up and call 911.
- The assistant does not look up accounts. TrainOn has no integration.
- Calls end after 40 seconds of silence (two 20-second checks) or 12 minutes total.

## What's in `knowledge/`

- `fd-answers.md` holds what the assistant may say. Each line cites the FD document it came from: Miranda's FAQ answers (Jul 2026), the Member Access & Guest Policy (Oct 2026), the 9.2.26 Training & Procedures manual, and the club directory.
- `clubs.json` holds the address, extension, staffed hours, entry method, classes, childcare and transfer numbers for each club.
- `prices.md` holds the membership prices from FD's Membership Options chart. It's loaded only when `QUOTE_PRICES=true`. By default the assistant sends callers to fdgyms.com or offers a tour.

To change an answer, edit these files and redeploy. Never add anything that isn't in an FD document.

### Gaps to close before go-live (ask Paul or Miranda)

- **Transfer contacts.** `transferNumbers` is empty for every club, so every handoff becomes a message until those numbers are filled in. Use the format +16015551234. Numbers are tried in the order listed.
- **Hours.** The manual marks the extensions as "needs review". Tyler confirmed Wiggins on Dec 31, 2026: Mon-Thu 6 to 9, Fri 6 to 5, Sat 8 to 2, Sun 1 to 5 (same as fdgyms.com). The October manual's 8 AM Friday is wrong. Tyler also confirmed Laurel opens at 6 AM on Fridays. Check the other clubs against fdgyms.com.
- **Door entry.** The July FAQ said Picayune and Columbia use the old barcode app and Meridian and McComb use fingerprint. Picayune has since moved to TrainOn, so this needs confirming.
- **Childcare.** Columbia, Picayune and McComb have it, but there's no source for its hours or age range, so the assistant won't give them.
- **Pickleball.** There's no source for which clubs have courts.
- **Amenities.** There's no per-club list of sauna, cryo, HydroMassage and red light.
- **Prices.** Whether to quote prices is Paul's call. If yes, set `QUOTE_PRICES=true`.
- **Retention.** No one has decided how long to keep recordings or transcripts.

## Setup

1. **Buy the number.** In the Twilio Console, go to Phone Numbers, then Buy a number. Pick a local 601 number with Voice. Under Voice Configuration, set "A call comes in" to Webhook, `https://<your server>/voice/incoming`, HTTP POST.
2. **Deploy.** Any host that keeps WebSockets open works: Render, Railway or Fly.io, using the included `Dockerfile`. Set the variables from `.env.example`. You need `ANTHROPIC_API_KEY`, and you create it in the Claude Console. Check `https://<server>/health`.
3. **Test.** Call the Twilio number directly before forwarding anything. Try hours, guests, age rules, "I want to cancel" (it should offer a message), and a keypad press.
4. **Pick the voice.** Choose an ElevenLabs voice and set `TTS_VOICE` to its id. Twilio recommends adding `-v4`. A blank value uses Twilio's default ElevenLabs voice.
5. **Forward the main line.** Ask FD's phone provider to forward all calls on (601) 345-3344 to the Twilio number. If the current phone menu lets each extension forward on its own, you can pilot one club first. Set `FORWARDED_FROM_CLUBS` if the forwarded calls arrive from a per-club line. Forwarding can be turned off as fast as it was turned on.

## Cost (Twilio list prices, Dec 2026)

| Item | Price |
|---|---|
| Inbound minute | $0.0085 |
| ConversationRelay, includes ElevenLabs voice and speech recognition | $0.07 per minute |
| Recording | $0.0025 per minute |
| Transfer leg to a cell | $0.014 per minute while connected |
| Number | $1.15 per month |

On top of that, Claude costs about $0.015 per minute on `claude-opus-5-5` (the default is now `claude-sonnet-5-5`, about half that). At 3,000 minutes a month, which is an estimate to replace with real call logs, the total is roughly $300 to $350 a month.

## Develop

```
npm install
npm test        # simulated calls with a fake Claude: transfer, message fallback, interruptions
npm start
```


## Call log webhook (weekly report)
Events go to NOTIFY_WEBHOOK_URL (n8n) as `{payload, ts, sig}`: `payload` is the event JSON (no transcript, with an `eventId`), `sig` is a base64 Ed25519 signature of `${ts}.${payload}`. The key is derived from TWILIO_AUTH_TOKEN (HKDF-SHA256, info `fd-lily-calls-v1`); /health shows the public key (base64 SPKI DER). **If the Twilio auth token is ever changed, the public key changes: copy the new one from /health into the n8n workflow.**
