# Phone Automations

Multi-tenant lead automation for local service businesses: missed-call text-back, instant lead replies, owner text commands, and SMS compliance. Next.js (App Router, v16) on Vercel, Supabase (Postgres + auth), Twilio (voice + SMS).

**What works today:** missed-call text-back (week 1, step 2). The schema for all of week 1 is written. Steps 3–5 are designed in [`docs/week-1-plan.md`](docs/week-1-plan.md) and not built yet.

## How missed-call text-back works

```
Caller ──► client's Twilio number ──► /api/twilio/voice
                                         └─ <Dial timeout=20> owner's cell (shows caller's real number)
           owner answers ──► /api/twilio/voice/dial-status ──► log call.answered
           no answer     ──► /api/twilio/voice/dial-status ──► log call.missed
                                         └─ text caller from the client's number (client's template)
                                         └─ caller still on the line hears "we're texting you"
           call ends     ──► /api/twilio/voice/status (safety net if no outcome was recorded)
```

The caller is **not** texted if they're on the client's opt-out list, the caller ID is withheld or non-US, the caller is the owner, the client is inactive, or they already got a missed-call text in the last 12 hours. Each of these is logged as `sms.suppressed` with a reason. See [`docs/week-1-plan.md`](docs/week-1-plan.md) for the full decision logic.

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
| `PUBLIC_BASE_URL` | Optional. Your ngrok URL locally; your production domain on Vercel if signature checks fail |

Apply the database schema: paste `supabase/migrations/20261204120000_initial_schema.sql` into the Supabase SQL editor, or with the Supabase CLI linked to your project:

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

Optional per-client settings: `ring_timeout_seconds` (default 20), `screen_calls` (default false, see "Voicemail" below), `active` (false = calls still forward, no automated texts).

Template keys you can override: `missed_call`, `missed_call_voice`, `missed_call_voice_no_text`, `screen_prompt`. Placeholders: `{business_name}`, `{review_link}`. First-contact texts automatically get "Reply STOP to opt out." unless the template already mentions STOP.

## Twilio console setup (per client)

Do this once per client. `YOUR_DOMAIN` is your Vercel production domain, e.g. `leads.example.com`.

1. **Buy a number.** Phone Numbers → Manage → Buy a number. Pick a local number in the client's area code with **Voice** and **SMS** capability.
2. **Point voice at the app.** Phone Numbers → Manage → Active numbers → click the number → **Voice Configuration**:
   - **Configure with:** Webhook, TwiML Bin, Function, Studio Flow or Proxy Service. Choose **Webhook**.
   - **A call comes in:** Webhook → `https://YOUR_DOMAIN/api/twilio/voice` → HTTP **POST**
   - **Primary handler fails:** a TwiML Bin that rings the owner directly, so calls still get through if the app or database is down. Create it under TwiML Bins with:
     ```xml
     <Response><Dial>+19125550100</Dial></Response>
     ```
     (use the owner's cell), then select it here.
   - **Call status changes:** `https://YOUR_DOMAIN/api/twilio/voice/status` → HTTP **POST**. Don't skip this. It's the safety net that texts callers who hang up while it's still ringing.
   - Save.
3. **Messaging (later).** "A message comes in" will point to `https://YOUR_DOMAIN/api/twilio/sms` once steps 4–5 are built; that route doesn't exist yet. Outbound texts already report delivery to `/api/twilio/sms/status` automatically.
4. **Register for A2P 10DLC before going live.** US carriers block or filter texts from unregistered 10-digit numbers. In the Console: Messaging → Regulatory Compliance (A2P 10DLC). Because you send on behalf of several businesses, each client is normally registered as its own brand with its own campaign and Messaging Service, and you add the client's number to that service. If you attach a number to a Messaging Service, check whether that service's *Integration* settings override the number's incoming-message webhook. Registration takes days to weeks, so start early.
5. **Insert the client row** (above) with this number as `twilio_number`.
6. **Test:** call the number from a phone that isn't the owner's. Let it ring out. You should hear the "we're texting you" message and get the text, and `events` should show `call.inbound`, `call.missed`, `sms.outbound`.

**Trial accounts:** a Twilio trial can only call and text numbers you've verified (Phone Numbers → Verified Caller IDs), and texts are prefixed with a trial notice. Upgrade before real use.

### Voicemail

If the owner's cell sends calls to its own voicemail **before** the ring timeout, Twilio sees the call as answered and no text goes out. Two fixes:

- Keep `ring_timeout_seconds` below the owner's carrier voicemail pickup (usually 25–30s; 20s default), or
- Set `screen_calls = true`. The owner then hears "Call for {business}. Press 1 to accept." and only a key press counts as answered. Voicemail can't press 1, so those calls are texted.

## Local testing with real calls

Twilio needs a public URL. With [ngrok](https://ngrok.com):

```bash
ngrok http 3000
```

Set `PUBLIC_BASE_URL=https://<your-subdomain>.ngrok-free.app` in `.env.local`, restart `npm run dev`, and temporarily point the number's webhooks at that ngrok URL.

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
