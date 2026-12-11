# Phone Automations

Multi-client lead automation for local service businesses: missed-call text-back, instant lead replies, owner text commands, and SMS compliance. Next.js (App Router, v16) on Vercel, Supabase (Postgres + auth), Twilio (voice + SMS).

**What works today:** all of week 1 ([`docs/week-1-plan.md`](docs/week-1-plan.md)).
- **#2 missed-call text-back** passed the real-call test ([results](docs/ngrok-test-results.md)).
- **#3 website lead reply**, **#4 owner `DONE <phone>` → review request** and **#5 STOP/START/HELP** are covered by unit tests and a live smoke test. Their real-text checklist is [`docs/sms-test.md`](docs/sms-test.md).

**Before real customers can get texts**, US carriers need A2P 10DLC (or toll-free) registration approved. Until then, texts to outside phones fail with `30034` (step 4 below).

## How missed-call text-back works

```
Caller ──► client's Twilio number ──► /api/twilio/voice
                                         └─ <Dial timeout=20> owner's cell (shows caller's real number)
                                              └─ owner hears "Press 1 to accept" (/voice/screen)
           owner presses 1           ──► /api/twilio/voice/dial-status ──► log call.answered
           no answer / busy /
           voicemail (no key press)  ──► /api/twilio/voice/dial-status ──► log call.missed
                                         └─ caller hears "Press 1 and we'll text you at this number…"
           caller presses 1          ──► /api/twilio/voice/text-consent ──► text caller from the client's number
                                         └─ "Thanks. We've sent you a text message."
           no key / caller hung up   ──► no text (sms.suppressed, reason no_consent, when we know)
           call ends                 ──► /api/twilio/voice/status (safety net if no outcome was recorded)
```

**Only callers who press 1 are texted.** Carriers don't count a phone call as permission to text, but they do count the caller pressing a key after being asked ("interactive" opt-in). The keypress is stored with the text, in `metadata.consent` on its `sms.outbound` event. Callers who hang up before the prompt aren't texted.

The caller isn't offered a text (and is **not** texted) if they're on the client's opt-out list, the caller ID is withheld or non-US, the caller is the owner, the client is inactive, or they already got a missed-call text in the last 12 hours. Each of these is logged as `sms.suppressed` with a reason. See [`docs/week-1-plan.md`](docs/week-1-plan.md) for the full decision logic.

## Website lead reply (#3)

Point the client's website form at `POST https://YOUR_DOMAIN/api/leads/<client id>`. It accepts JSON or ordinary form fields:

| Field | |
| --- | --- |
| `phone` | required; a US/Canada number in any common format |
| `name` | optional; the text greets them by first name |
| `message` | optional; saved with the lead |
| `website` | **honeypot**: hide this field with CSS. Bots fill it in; posts with it are silently dropped |

The lead is logged (`lead.received`) and gets the `lead_reply` text from the client's number right away. It answers `{"ok":true}`, or `{"ok":false,"error":"…"}` with a 400 the form can show. Abuse limits:
- 5 posts per IP per 10 minutes, per server instance;
- one lead reply per phone number per 12 hours;
- the opt-out list.

Any website may post (CORS `*`), because the form lives on each client's own site.

```js
await fetch("https://YOUR_DOMAIN/api/leads/CLIENT_ID", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name, phone, message }),
});
```

## Texts in (#4, #5)

Everything texted to a client's number is logged as `sms.inbound`, then handled in this order:

1. **STOP** (also STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE). The number goes on the client's opt-out list and gets one confirmation. Every send path checks this list. **START**/UNSTOP, or YES from someone who is opted out, removes them. **HELP**/INFO replies with the business name and number. A keyword only counts when it's the whole message, so "stop by at 3" is just a message.
2. **`DONE <phone>` from the owner's cell** texts that customer the `review_request` (with the client's `google_review_link`), then confirms to the owner. The owner is told instead when:
   - the number can't be read;
   - there's no review link;
   - the customer opted out;
   - the customer already got a request in the last 30 days.
3. **Anything else from a customer** is answered by the **AI assistant** when it's on for the client (see below); otherwise it's **forwarded to the owner's cell** from the business number. The forward reads `Text from (912) 555-1234:`, then the message (up to 1,000 characters; photos are noted), then "Reply here to answer them." Replies to the missed-call and lead texts reach a person this way. Forwards still go out when the client is inactive, because it's the owner's own line.
4. **Anything else from the owner's cell is passed on to a customer** from the business number, so customers only ever see one number and the owner's cell stays private (`purpose` = `owner_reply`):
   - **Starts with a phone number** (`9125551234 On my way`, `(912) 555-1234: On my way`): sent to that number, without the number.
   - **A plain reply** goes to whoever the owner was last texting with in the last 72 hours: the latest forwarded customer, or the customer the owner last replied to. A plain reply that contains another customer's number (in full or its last 7 digits, in any common format, even next to other numbers) is refused with a note, so one customer is never handed another's number; starting with the customer's number is the way to send one on purpose.
   - **Two customers close together:** if another customer texted within 30 minutes of the latest one and the owner hasn't picked either, nothing is sent and the owner is asked to start with the number.
   - The owner gets a text back only when something wasn't sent: no recent customer, a number it can't read, the customer opted out, too long (1,000 characters), or a send failure. Photos aren't passed on yet (the words are, and the owner is told).
   - "Done, see you Tuesday" is a reply. Only `DONE` followed by a number (or bare `DONE`) is the review command.

## AI text assistant

Off by default (`clients.ai_enabled`). When it's on, a customer's text (after a missed call, a website lead, or out of the blue) is answered by Claude as the business, from the business number:

- It replies in one or two short sentences, answers what it can from the client's `ai_profile`, and asks the profile's `questions` one at a time. It only states facts that are in the profile; prices, times and anything else it isn't sure of are left for the owner.
- **The owner hears about every new conversation:** a heads-up on the assistant's first reply ("New text from (912) 555-1234: … The assistant is replying"), then a **summary at handoff**: `🔥 Seller lead: (912) 555-1234` plus one to three lines, and "Reply here to text them, or CALL to ring them now." Urgent texts are handed off at once and marked 🚨.
- It hands off when it has the main details, when the customer asks for a person or is upset, after its 6th reply at most, or straight away if it's urgent.
- **The owner takes over by replying** (the reply goes out from the business number, see "Texts in"), by `CALL`, when the customer sends a photo, or whenever one of the customer's texts is forwarded to them. After that the assistant stays quiet for that customer and their texts are forwarded. A conversation with no texts either way for 7 days starts fresh with the assistant; `AI OFF <number>` never resets.
- **If the customer stops replying before handoff**, a scheduled job (`vercel.json` → `stalled-conversations`, every 10 minutes) sends the owner `⏸ <label>: (912) 555-1234 (stopped replying)` with a summary after 30 quiet minutes, and hands the conversation over. Nothing is sent to the customer. If the customer texts while the summary is being written, the job leaves the conversation alone. The same job re-sends any summary that didn't reach the owner (`🔥 Lead: …`, or `🚨` when urgent). The route needs `CRON_SECRET`.
- **Overlapping texts:** if the customer sends two texts quickly, only the newest is answered (its turn sees both). The assistant re-checks STOP and owner takeover after Claude answers, and claims its turn with a compare-and-set write, so a reply never goes out after the owner has stepped in.
- **No text is ever lost:** every forward to the owner also carries the customer's earlier texts that the assistant didn't answer and the owner didn't see, so a text the assistant set aside for a newer one still reaches the owner if that newer one ends up forwarded (a photo, a Claude failure, the owner taking over). If the assistant drops out partway through a conversation (Claude fails, or the assistant is switched off), the forward also gives the owner what the customer told it so far. A handoff summary is stored as pending until the owner has it: if Twilio fails to send it (it's tried twice), it rides along with the customer's next forwarded text, and the scheduled job re-sends it within about 10 minutes. A forward that fails leaves the conversation with the assistant, so the scheduled job still sends the owner a summary.
- **Photos:** a photo mid-conversation hands it to the owner with a summary of what the assistant gathered (`📷 <label>: (912) 555-1234 sent a photo`); a photo as the first text is forwarded and the owner takes over.
- **Fails safe:** if Claude errors or takes longer than 10 s, the customer's text is forwarded to the owner as usual and a `system.error` (`stage` = `assistant`) is logged. STOP/START/HELP and opted-out customers never reach the assistant.
- Uses `claude-opus-5-5` at low effort with structured output and Anthropic's server-side refusal fallback. Needs `ANTHROPIC_API_KEY`.
- State is in `conversations` (one row per client + customer: `mode` = `ai` or `owner`, `ai_turns`, `summary`). Texts are logged as `sms.outbound` with `purpose` = `ai_reply` (to the customer) and `lead_summary` (to the owner).

`ai_profile` fields (all optional text): `owner_name`, `about`, `services`, `service_area`, `hours`, `pricing`, `faqs`, `questions` (array), `tone`, `urgent`, `avoid`. Example:

```sql
update clients set ai_enabled = true, ai_profile = '{
  "owner_name": "Mike",
  "about": "Family-owned plumbing company in Savannah.",
  "service_area": "Savannah, Pooler, Richmond Hill",
  "hours": "Mon-Fri 8am-5pm, emergencies 24/7",
  "questions": ["What is the problem?", "What is the address?", "When would you like someone out?"],
  "urgent": "flooding, burst pipes, no water, gas smell"
}' where twilio_number = '+1TWILIONUMBER';
```

### Owner commands (texted to the business number from the owner's cell)

| Text | Does |
| --- | --- |
| *(any message)* | Sent to the customer you were last dealing with, from the business number. Start with a number to pick someone: `9125551234 On my way` |
| `CALL` / `CALL 9125551234` | Your phone rings from the business number; press 1 and you're connected to the customer, who sees the business number |
| `DONE 9125551234` | Sends that customer the review request |
| `AI OFF` / `AI ON` | Turns the assistant off or on for the whole line |
| `AI OFF 9125551234` / `AI ON 9125551234` | Keeps the assistant away from one customer for good, or hands them back to it |

A command only counts when it's followed by nothing or just a phone number. "Done, see you 12/21 at 8:00" or "Call 911 if it floods" are passed on to the customer as replies. A command word followed by anything with a phone number in it ("DONE 9125559876 thanks", "Done with 9125559876", "Done9125559876", "Call (912) 555-0187, ask for Sarah") is refused with a note, never passed on, because it would hand one customer another's number; the business's own numbers ("Done! Call me at <owner cell>") don't count. Tapback reactions ("Liked “…”") are ignored, and a reaction or copy that quotes one of the app's own texts (any quote marks, so other languages' reactions too) is refused when the quoted part carries a customer's number or is most of that text. Quoting a customer's own words back ("Confirming “123 Oak Street”") is a normal reply.

## Local setup

```bash
npm install
```

```bash
cp .env.example .env.local
```

Fill in `.env.local` (it is gitignored; never commit real secrets):

| Variable | Where to find it |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio Console → Account Info (home page) |
| `ANTHROPIC_API_KEY` | Claude Console (console.anthropic.com) → API keys. Only needed for the AI assistant |
| `CRON_SECRET` | Any random string of 32+ characters. Vercel sends it to the scheduled stalled-conversation job |
| `PUBLIC_BASE_URL` | Optional. Your ngrok URL locally; your production domain on Vercel if signature checks fail |

**Database:** the schema is already applied to the Supabase project **Phone Automations** (`ehuzkynfvsoisxlidczv`, us-east-1). The file names in `supabase/migrations/` match that project's migration history. To set up a fresh project instead, run the files in order in the Supabase SQL editor, or with the Supabase CLI linked to that project:

```bash
npx supabase db push
```

Then run the app:

```bash
npm run dev
```

Check everything:

```bash
npm test
```

```bash
npm run typecheck && npm run lint
```

> `.npmrc` sets `legacy-peer-deps=true`. Without it, npm 10 crashes resolving vitest 4's optional browser-mode peers.

## Add a client

Until there's an admin UI, insert a row in the Supabase SQL editor:

```sql
insert into public.clients (business_name, owner_cell, twilio_number, google_review_link, templates)
values (
  'Coastal Plumbing',
  '+19125550100',             -- owner's cell, E.164
  '+19125550199',             -- the Twilio number you bought for them
  'https://g.page/r/XXXX/review',
  '{"missed_call": "Hi, this is {business_name}! Sorry we missed you. What can we help with?"}'
);
```

Optional per-client settings: `ring_timeout_seconds` (default 20), `screen_calls` (default true, see "Voicemail" below), `active` (false = calls still forward, no automated texts).

Template keys you can override (defaults in [`src/lib/templates.ts`](src/lib/templates.ts)):
- calls: `missed_call` (the text), `missed_call_consent_prompt` (the press-1 question; keep "Press 1" and the rates line), `missed_call_voice` (after they press 1), `missed_call_voice_no_text`, `screen_prompt`;
- texts: `lead_reply`, `review_request`, `help`, `stop_confirmation`, `start_confirmation`.

Placeholders: `{business_name}`, `{business_phone}`, `{review_link}`, `{name}` (the lead's first name), `{message}`. Missed-call, lead and review texts automatically get "Reply STOP to opt out." unless the template already mentions STOP.

## Twilio console setup (per client)

Do this once per client. `YOUR_DOMAIN` is your Vercel production domain, e.g. `leads.example.com`.

1. **Buy a number.** Phone Numbers → Manage → Buy a number. Pick a local number in the client's area code with **Voice** and **SMS** capability.
2. **Point voice at the app.** `npm run twilio:configure -- +1TWILIONUMBER` sets the two voice webhooks below and the messaging webhook in step 3 from `PUBLIC_BASE_URL`. To do it by hand instead: Phone Numbers → Manage → Active numbers → click the number → **Voice Configuration**:
   - **Configure with:** Webhook, TwiML Bin, Function, Studio Flow or Proxy Service. Choose **Webhook**.
   - **A call comes in:** Webhook → `https://YOUR_DOMAIN/api/twilio/voice` → HTTP **POST**
   - **Primary handler fails:** a TwiML Bin that rings the owner directly, so calls still get through if the app or database is down. Create it under TwiML Bins with:
     ```xml
     <Response><Dial>+19125550100</Dial></Response>
     ```
     (use the owner's cell), then select it here.
   - **Call status changes:** `https://YOUR_DOMAIN/api/twilio/voice/status` → HTTP **POST**. Don't skip this. It's the safety net that records the outcome when a call ends without the `<Dial>` action reporting one (such callers were never asked to press 1, so they aren't texted).
   - Save.
3. **Point messaging at the app.** `npm run twilio:configure` sets this too. By hand: **Messaging Configuration → A message comes in:** Webhook → `https://YOUR_DOMAIN/api/twilio/sms` → HTTP **POST**. Outbound texts report delivery to `/api/twilio/sms/status` on their own.
4. **Register for A2P 10DLC before going live.** US carriers block or filter texts from unregistered 10-digit numbers. In the Console: Messaging → Regulatory Compliance (A2P 10DLC). Because you send on behalf of several businesses, each client is normally registered as its own brand with its own campaign and Messaging Service, and you add the client's number to that service. If you attach a number to a Messaging Service, check whether that service's *Integration* settings override the number's incoming-message webhook. Registration takes days to weeks, so start early.
5. **Insert the client row** (above) with this number as `twilio_number`.
6. **Check, then test:** `npm run check:setup -- +1TWILIONUMBER` verifies everything without placing a call. Then follow [`docs/ngrok-test.md`](docs/ngrok-test.md).

**Trial accounts:** a Twilio trial can only call and text numbers you've verified (Phone Numbers → Verified Caller IDs), and texts are prefixed with a trial notice. Upgrade before real use.

### Voicemail

To Twilio, a call picked up by the owner's voicemail looks answered. So by default (`screen_calls = true`) the owner hears "Call for {business}. Press 1 to accept." and only a key press counts as answered. Voicemail can't press 1, so those callers are offered the text.

If a client doesn't want to press 1, set `screen_calls = false`. Then keep `ring_timeout_seconds` below their carrier's voicemail pickup (usually 25–30s) so the timeout fires first; if their voicemail answers sooner, those callers are never offered a text.

## Local testing with real calls

Step-by-step in [`docs/ngrok-test.md`](docs/ngrok-test.md) (calls) and [`docs/sms-test.md`](docs/sms-test.md) (texts). With only one phone, `npm run test:call` and `npm run test:text` let a second Twilio number play the customer. In short:

```bash
ngrok http 3000
```

Put the https URL in `.env.local` as `PUBLIC_BASE_URL`, then restart `npm run dev` and run:

```bash
npm run twilio:configure -- +1TWILIONUMBER
```

```bash
npm run check:setup -- +1TWILIONUMBER
```

Then place the test calls in the doc.

## Deploying to Vercel

1. Import the repo in Vercel.
2. Project → Settings → Environment Variables: add every variable from `.env.example` (mark the Twilio auth token and Supabase service role key as sensitive).
3. Deploy, then set the Twilio webhooks to the production domain.

## Security

- **Every Twilio route validates `X-Twilio-Signature`** with your auth token before doing anything, and fails closed (403 for a bad or missing signature, 500 if the token isn't configured). The signed URL is rebuilt from `PUBLIC_BASE_URL` or Vercel's forwarded-host headers, because the URL Next.js sees internally can differ from the one Twilio signed. If every request gets 403 in production, set `PUBLIC_BASE_URL` to the exact domain in the Twilio console.
- **Secrets are only in `.env.local` / Vercel env vars.** `.gitignore` excludes `.env*` except `.env.example`.
- **The service-role key is server-only.** Webhooks use it; RLS blocks the anon key from everything.

## Reports

Everything is in `events`. Example: last month's missed calls and text-backs per client:

```sql
select c.business_name,
       count(*) filter (where e.type = 'call.inbound')  as calls,
       count(*) filter (where e.type = 'call.missed')   as missed,
       count(*) filter (where e.type = 'sms.outbound' and e.metadata->>'purpose' = 'missed_call_textback') as texted_back
from events e
join clients c on c.id = e.client_id
where e.created_at >= date_trunc('month', now()) - interval '1 month'
  and e.created_at <  date_trunc('month', now())
group by c.business_name;
```
