# Week 1 plan: schema and routes

**Status (2026-12-05):** all five are built.
- #2 passed the real-call test ([results](ngrok-test-results.md)).
- #3–#5 pass unit tests and a live smoke test against Supabase and Twilio. Their real-text checklist is [`sms-test.md`](sms-test.md).
- Where the build differs from this plan, it's marked **Built:** below. The schema is applied to the Supabase project **Phone Automations** (`ehuzkynfvsoisxlidczv`), and its security advisor reports no issues.

Scope (week 1 only):

1. Clients table
2. Missed-call text-back (no answer, busy, or voicemail → text the caller)
3. Instant lead reply from a website form
4. Owner `DONE <phone>` → review request
5. Log every call and text; STOP/HELP opt-outs

## Schema

Two migrations in [`supabase/migrations/`](../supabase/migrations/):
- `initial_schema` creates the tables;
- `move_rls_helper_to_private_schema` moves the row-level-security helper out of the public API, after Supabase's security advisor flagged it.

Phone numbers are E.164 everywhere (`+19125551234`), enforced by a check constraint.

### `clients`: one row per business

| Column | Notes |
| --- | --- |
| `id` | uuid; used in `/api/leads/[clientId]` |
| `business_name` | |
| `owner_cell` | E.164; calls forward here; only this number may send `DONE` |
| `twilio_number` | E.164, unique; how inbound calls and texts find their client |
| `google_review_link` | used by the `DONE` review request |
| `templates` | jsonb of per-client overrides; defaults live in `src/lib/templates.ts` |
| `ring_timeout_seconds` | default 20 |
| `screen_calls` | default **true**: owner presses 1 to accept, so voicemail counts as missed (see below) |
| `timezone` | for reports |
| `active` | false = calls still forward and get logged, but no automated texts |

### `events`: every call and text, for reports

`client_id`, `type`, `contact_phone`, `twilio_sid`, `status`, `body`, `metadata`, `created_at`.

| `type` | Written by |
| --- | --- |
| `call.inbound` | every call (#2) |
| `call.owner_accepted` | owner pressed 1 (#2) |
| `call.answered` / `call.missed` | one per call, enforced by a unique index (#2) |
| `sms.outbound` | every text we send; `metadata.purpose` = `missed_call_textback`, `lead_reply`, `review_request`, `help_reply` |
| `sms.suppressed` | a text we chose not to send; `metadata.reason` says why |
| `sms.inbound` | every text received (#4/#5) |
| `lead.received` | website form (#3); name and message in `metadata` |
| `command.received` | owner `DONE` (#4) |
| `optout.stop` / `optout.start` / `optout.help` | keywords (#5) |
| `system.error` | anything a human should look at |

Delivery status (`queued` → `sent` → `delivered` / `undelivered`) is written back onto the `sms.outbound` row by `/api/twilio/sms/status`.

### `opt_outs`: per-client STOP list

Primary key `(client_id, phone)`, plus `keyword` and `created_at`. Every send path checks it first.

### `client_members`: dashboard access (later)

Maps Supabase auth users to clients. Only used by RLS today.

### Row-level security

On for every table. Members can **read** their own clients' rows. Only the service role (the server) can write. I verified this on Postgres 16:
- a member sees only their client's events;
- a non-member and `anon` see nothing;
- `authenticated` inserts, updates and deletes are refused.

## Routes

| Route | For | Status |
| --- | --- | --- |
| `POST /api/twilio/voice` | Number → "A call comes in". Rings the owner's cell for 20s, with screening | ✅ #2 |
| `POST /api/twilio/voice/screen` | Owner hears "Call for {business}. Press 1 to accept." | ✅ #2 |
| `POST /api/twilio/voice/screen-result` | Records the owner's key press | ✅ #2 |
| `POST /api/twilio/voice/dial-status` | `<Dial action>`: answered or missed → text-back | ✅ #2 |
| `POST /api/twilio/voice/status` | Number → "Call status changes". Safety net when the caller hangs up while it's ringing | ✅ #2 |
| `POST /api/twilio/sms/status` | Delivery status for texts we send | ✅ #2 |
| `POST /api/leads/[clientId]` | Website form webhook → text the lead | ✅ #3 |
| `POST /api/twilio/sms` | Number → "A message comes in": STOP/START/HELP, owner `DONE`, customer replies | ✅ #4, #5 |

Every `/api/twilio/*` route validates `X-Twilio-Signature` and fails closed.

### #2: how "missed" is decided

1. Inbound call → `<Dial timeout="20" answerOnBridge>` to the owner's cell, showing the caller's real number.
2. With screening on, the owner must press 1. **Voicemail can't press 1**, so a call the owner's voicemail picks up counts as missed. This is how the "voicemail" case in the spec is handled.
3. `dial-status` gets `DialCallStatus`. Answered means `completed` **and** (screening off, or the owner pressed 1). Everything else is missed: `no-answer`, `busy` (owner declined), `failed`, `canceled`, voicemail, and any status we don't recognize.
4. If the caller hangs up while it's still ringing and Twilio doesn't call `dial-status`, the number's call-status callback asks Twilio's API whether the owner's leg was answered, then runs the same handler.
5. Before texting, the outcome is written to `events`, guarded by a unique index on the call. A duplicate webhook can't send a second text.
6. No text (logged as `sms.suppressed` with a reason) when the client is inactive, the caller ID is withheld or not a US number, the caller is the owner, the caller is opted out, or they already got a missed-call text in the last 12 hours.

**Screening tradeoff:** the owner presses 1 on every business call. The alternative is Twilio's answering-machine detection on the owner's leg (the SDK supports `machineDetection` on `<Number>`). That needs no key press, but it adds a few seconds before connecting, costs extra per call, and I couldn't verify how it behaves inside `<Dial>` from here. Screening is deterministic, so it's the default. A client can turn it off and rely on the 20s timeout beating their carrier's voicemail.

### #3: `POST /api/leads/[clientId]`

- Body: `{ name, phone, message }` (JSON or form-encoded), validated with zod.
- CORS for the client's website, a honeypot field, and a per-IP rate limit (pattern from lchs-web-app `src/lib/rate-limit.ts`).
- Unknown `clientId` → 404. Inactive client → logged, no text.
- Checks the opt-out list, texts the lead from the client's number (`lead_reply` template plus the opt-out line), then logs `lead.received` and `sms.outbound`.
- Your earlier spec also texted the owner a summary; this one doesn't, so it's left out. It's a two-line addition if you want it back.

**Built:**
- CORS is `*`, not per-client origins. There's no column for a client's website, and CORS doesn't stop non-browser abuse anyway.
- The rate limit is 5 posts per IP per 10 minutes. It's in memory, so it counts per server instance.
- Each number gets at most one lead reply per 12 hours.
- Suppressed texts still answer `{"ok":true}`, so the form can't be used to probe who opted out.

### #4 and #5: `POST /api/twilio/sms`

The client is found by the `To` number, `sms.inbound` is logged, then handling goes in this order:

1. **Compliance keywords** (whole message, case-insensitive):
   - STOP / STOPALL / UNSUBSCRIBE / CANCEL / END / QUIT → add to `opt_outs`. No reply from us; the carrier and Twilio send the confirmation.
   - START / UNSTOP / YES → remove from `opt_outs`.
   - HELP / INFO → reply with the client's `help` template (business name and how to opt out).
2. **Owner commands**, only when `From` is the client's `owner_cell`: `DONE 9125551234` sends that customer the `review_request` template with `{review_link}`, then confirms to the owner. It's skipped (and the owner is told) if the customer is opted out or the client has no review link. A `DONE` from any other number is treated as an ordinary message.
3. **Anything else** is a customer message: forwarded to the owner's cell (see open question 1).

Twilio has its own STOP/HELP handling on long codes. How it interacts with ours is in the open questions.

**Built**, with these changes from the plan above:
- **We send the STOP, START and HELP confirmations ourselves.** In the real-call test (#9), Twilio sent nothing back for HELP, so its built-in keyword replies aren't on for this number. The STOP confirmation can't double up: if Twilio does block the number, our confirmation fails with `21610`, which is logged as expected rather than as an error.
- **YES only re-subscribes** someone who is currently opted out. From anyone else it's an ordinary reply ("Yes, Tuesday works").
- **OPTOUT and REVOKE** also count as STOP, matching the FCC's 2025 opt-out rule.
- **HELP replies:** at most one per number every 10 minutes, so two auto-responders can't loop.
- **`DONE` won't re-send** a review request to the same customer within 30 days; the owner is told instead. An inactive client tells the owner texts are paused.
- **Compliance replies** go out even to opted-out numbers and for inactive clients.

### Vapi (later, not week 1)

Reuse the lchs-web-app `/api/vapi/lead` pattern:
- a shared secret in `x-vapi-secret` (or `Authorization: Bearer`), checked with `timingSafeEqual` before any work;
- handle `tool-calls` (`save_lead`) and `end-of-call-report` as a fallback, deduplicated by call id in `events`;
- plus a one-shot `scripts/configure-vapi.mjs`.

For multiple clients, the route becomes `/api/vapi/[clientId]` or maps Vapi's phone number id to a client.

## Open questions

1. ~~**Customer replies.**~~ Decided 2026-12-05: forward them to the owner's cell from the business number:

   ```
   Text from (912) 555-1234:
   <message>

   Reply here to answer them.
   ```

   - Logged as `sms.outbound` with `purpose` = `customer_forward`.
   - Built 2026-12-11: the owner replies to that text and the app passes it on from the business number (`owner_reply`); starting with a number picks the customer. See README → "Texts in".
2. ~~**STOP/HELP double replies.**~~ Answered by real-call test #9: Twilio sent no HELP reply on this number, so the app sends its own (see #4 and #5 above). Re-check if a client's number is put in a Messaging Service with Advanced Opt-Out turned on.
3. **Inactive clients.** Should `active = false` also stop forwarding calls? Today it only stops texts.
