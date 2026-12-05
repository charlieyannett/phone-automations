# Testing missed-call text-back with real calls (ngrok)

Real-call test for missed-call text-back (#2). It passed on 2026-12-05 ([results](ngrok-test-results.md)). The texting features (#3–#5) have their own checklist in [`sms-test.md`](sms-test.md). It takes about 30 minutes.

**You need:**
- this repo on your computer (Node 22+);
- a free [ngrok](https://ngrok.com) account;
- a Twilio account with one voice + SMS number;
- a Supabase project;
- **two phones**: the owner's cell (yours), and a "customer" phone that is not the owner's (a partner's or a second line).

On a Twilio trial, add both phones under Phone Numbers → Verified Caller IDs first.

## 1. Set up (once)

```bash
npm install
```

```bash
cp .env.example .env.local
```

Fill in the Supabase and Twilio values in `.env.local` (README → Local setup). The Supabase values come from the **Phone Automations** project, where the schema is already applied. Then add a test client in that project's SQL editor:

```sql
insert into public.clients (business_name, owner_cell, twilio_number, google_review_link)
values ('Test Plumbing', '+1OWNERCELL', '+1TWILIONUMBER', 'https://g.page/r/test/review');
```

## 2. Start the tunnel and the app

In one terminal:

```bash
ngrok http 3000
```

Copy the `https://….ngrok-free.app` URL into `.env.local` as `PUBLIC_BASE_URL`. If your ngrok account has a free static domain, use `ngrok http --url=<your-domain> 3000` so the URL stays the same between sessions. In a second terminal:

```bash
npm run dev
```

## 3. Point the number at the tunnel and run the pre-flight check

```bash
npm run twilio:configure -- +1TWILIONUMBER
```

```bash
npm run check:setup -- +1TWILIONUMBER
```

`check:setup` must end with **All set**. Without placing a call, it verifies:
- your env vars;
- the tables and the client row;
- your Twilio credentials and the number's webhooks;
- that the app is reachable through ngrok, rejects an unsigned webhook, and accepts a correctly signed one.

## 4. Place the test calls

Call the Twilio number **from the customer phone**. Run them in this order.

Between missed-call tests, reset the 12-hour "already texted" cooldown, or the next test will correctly send nothing:

```sql
delete from events
where type = 'sms.outbound'
  and metadata->>'purpose' = 'missed_call_textback'
  and contact_phone = '+1CUSTOMERPHONE';
```

| # | Do this | Owner phone | Customer phone | Expected `events` |
| --- | --- | --- | --- | --- |
| 1 | Owner answers, **presses 1**, talks, hangs up | Rings, showing the customer's number; prompt "Call for Test Plumbing. Press 1 to accept." | Normal call | `call.inbound`, `call.owner_accepted`, `call.answered`. **No text.** |
| 2 | Owner **doesn't answer**; let it ring out. Customer **presses 1** at the prompt | Rings ~20s | Hears "Sorry, we can't get to the phone right now. Press 1 and we'll text you…", presses 1, hears "Thanks. We've sent you a text message.", then gets the text | `call.inbound`, `call.missed` (`dial_call_status` = `no-answer`), `sms.outbound` with `metadata.consent` → `delivered` |
| 3 | Reset cooldown. Owner **declines** (red button); customer presses 1 | Rings, then declined | Same as 2 | `call.missed` (`busy` or `no-answer`), `sms.outbound` |
| 4 | Reset cooldown. Owner **answers but doesn't press 1**, waits for the prompt to end; customer presses 1 | Prompt, then the owner leg drops | Same as 2 | `call.missed` with `owner_accepted: false`, `sms.outbound` |
| 5 | Reset cooldown. Real voicemail: set `ring_timeout_seconds = 45` for the client, don't touch the owner phone; customer presses 1 | Rings until its voicemail picks up | Same as 2 | `call.missed`, `sms.outbound`. Afterwards set it back to 20 |
| 6 | Reset cooldown. **Customer hangs up after ~2 rings** | Stops ringing | **No text** (they were never asked) | `call.missed` only (`source` = `dial_action`), or `sms.suppressed` (`reason` = `no_consent`) if it came through `status_callback` |
| 6b | Reset cooldown. Let it ring out, then **don't press anything** at the prompt | Rings ~20s | Hears the prompt, then "Please try us again shortly." **No text** | `call.missed`, `sms.suppressed` (`reason` = `no_consent`, `asked` = true) |
| 7 | **Don't** reset (after a test that sent a text). Call again, let it ring out | Rings | No prompt; hears "…Please try us again shortly." **No text** | `call.missed`, `sms.suppressed` (`reason` = `recently_texted`) |
| 8 | Reset cooldown. Customer dials `*67` + number (hides caller ID) | Rings, showing your Twilio number | No text | `sms.suppressed` (`reason` = `caller_not_textable`) |
| 9 | From the customer phone, **text `HELP`** to the Twilio number | – | Note any automatic reply | Nothing yet (`/api/twilio/sms` isn't built). This shows what Twilio does on its own |

Test 6 confirmed on 2026-12-05 that Twilio reports a caller hang-up to `dial-status` ([results](ngrok-test-results.md)). With press-1 consent, a caller who hangs up is never texted, whichever path reports it.

## 5. Look at what was logged

```sql
select created_at, type, contact_phone, status,
       metadata->>'source'           as source,
       metadata->>'dial_call_status' as dial_status,
       metadata->>'reason'           as reason,
       metadata->>'error'            as error,
       metadata->>'error_code'       as error_code
from events
order by created_at desc
limit 40;
```

## 6. Send me the results

Mark each test pass or fail, include the query output (redact phone numbers if you like), and say what test 9 returned. Then I'll build #3–#5.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Caller hears "an application error has occurred" | The app returned an error. Check the `npm run dev` terminal, and Twilio Console → Monitor → Logs → Errors |
| `npm run dev` logs `invalid signature` / 403 | `PUBLIC_BASE_URL` doesn't exactly match the ngrok URL Twilio is calling. Fix it, restart `npm run dev`, re-run `twilio:configure` |
| `sms.outbound` is `queued`/`sent`, then `undelivered`, and `error_code` is `30034` | The app worked; US carriers blocked the text because the number isn't A2P 10DLC registered yet (README → Twilio console setup, step 4) |
| `sms.outbound` is `failed`, error mentions an unverified number | Trial account: verify the customer phone under Verified Caller IDs |
| `sms.outbound` is `failed` with `21610` | The customer phone texted STOP to this number earlier. Text `START` to undo |
| Owner phone shows the Twilio number instead of the caller | Expected for withheld callers (test 8). For normal callers, tell me: it means Twilio refused the caller-ID passthrough |
| Every call is "missed" even when the owner pressed 1 | Look for `call.owner_accepted`. If it's missing, the `screen-result` request failed; check the dev terminal |
