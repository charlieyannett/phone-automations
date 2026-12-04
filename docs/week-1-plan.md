# Week 1 plan: schema, file structure, build order

Status: **step 2 (missed-call text-back) is built and tested.** Step 1 (schema) is written as a migration but not yet applied to any Supabase project. Steps 3–5 are designed below but not built.

## Schema

One migration: `supabase/migrations/20261204120000_initial_schema.sql`. Phone numbers are E.164 everywhere (`+19125551234`), enforced by a check constraint.

| Table | Purpose | Key columns |
| --- | --- | --- |
| `clients` | One row per business | `business_name`, `owner_cell`, `twilio_number` (unique), `google_review_link`, `templates` (jsonb overrides), `ring_timeout_seconds` (default 20), `screen_calls`, `timezone`, `active` |
| `client_members` | Which Supabase auth users can read a client's data (future owner dashboard) | `client_id`, `user_id`, `role` |
| `events` | Append-only log for reports: calls, texts, leads, commands, opt-outs, errors | `client_id`, `type` (checked list), `contact_phone`, `twilio_sid`, `status`, `body`, `metadata` |
| `opt_outs` | Per-client STOP list | PK `(client_id, phone)` |
| `quote_followups` | Day 2/5/9 sequences (step 4) | `client_id`, `customer_phone`, `status`, `steps_sent`, `next_send_at`; one `active` row per customer |

Design choices:

- **Leads live in `events`** (`type = 'lead.received'`, name/message in `metadata`), as you specified. If you later want a CRM-style lead list with statuses, that becomes its own table.
- **Templates are a jsonb map** on `clients`. Defaults are in `src/lib/templates.ts`; a client only stores the keys they've customized. Missing placeholders render blank, so a customer never sees `{name}`.
- **One outcome per call** is enforced by a partial unique index (`events_one_call_outcome`). The handler records the outcome *before* texting, so duplicate webhooks can't double-text.
- **RLS is on for every table.** Members can `select` their own clients' rows; nobody but the service role can write. Verified against Postgres 16: a member sees only their client's events, a non-member and `anon` see zero rows, and `authenticated` inserts/updates/deletes are refused.

## File structure

```
supabase/migrations/20261204120000_initial_schema.sql   ✅
src/
  app/api/
    twilio/
      voice/route.ts                 ✅ inbound call → ring owner's cell (TwiML <Dial>)
      voice/dial-status/route.ts     ✅ <Dial action>: answered vs missed → text back
      voice/status/route.ts          ✅ "call status changes" safety net
      voice/screen/route.ts          ✅ optional "press 1 to accept" for the owner
      voice/screen-result/route.ts   ✅
      sms/status/route.ts            ✅ delivery status for texts we send
      sms/route.ts                   ⏳ step 4/5: inbound texts (STOP/START/HELP, owner commands, customer replies)
    leads/[clientId]/route.ts        ⏳ step 3: website form → text lead + owner
    cron/quote-followups/route.ts    ⏳ step 4: Vercel Cron, sends due follow-ups
  lib/
    env.ts, phone.ts, templates.ts, validation.ts        ✅
    supabase/admin.ts, server.ts                         ✅ (patterns from lchs-web-app)
    twilio/client.ts, send-sms.ts, webhook.ts, twiml.ts, calls.ts   ✅
    clients/repository.ts, types.ts                      ✅
    events/log.ts, types.ts                              ✅
    compliance/opt-outs.ts                               ✅  (keywords.ts ⏳ step 5)
    calls/forward.ts, outcome.ts, missed-call.ts, deps.ts   ✅
    sms/delivery-status.ts                               ✅
    commands/parse.ts                                    ⏳ step 4
    quotes/followups.ts                                  ⏳ step 4
  test/                                                  ✅ 73 tests
vercel.json                                              ⏳ step 4 (cron)
```

## How step 2 decides "missed"

1. `voice` returns `<Dial timeout=20 action=/dial-status answerOnBridge>` to the owner's cell, showing the real caller's number.
2. `dial-status` gets `DialCallStatus`. Only `completed` (owner leg connected) counts as answered; `no-answer`, `busy`, `failed`, `canceled`, and anything unrecognized count as missed.
3. With `screen_calls` on, the owner must also press 1. This catches the owner's carrier voicemail picking up, which would otherwise look "answered".
4. `status` (the number's call-status callback) is a safety net. If a call ends with no outcome recorded, it asks Twilio's API whether the forwarded leg was answered and runs the same handler. Both paths share the one-outcome-per-call index, so at most one text goes out.
5. Before texting, the handler skips the text (and logs `sms.suppressed` with a reason) when the client is inactive, the caller ID is withheld or not a US number, the caller is the owner, the caller is opted out, or we already texted them in the last 12 hours.

## Steps 3–5 (designed, not built)

- **Step 3, `POST /api/leads/[clientId]`:** zod-validated `{name, phone, message}`, CORS for the client's website, honeypot field and rate limit (pattern from lchs-web-app). It texts the lead (`lead_reply` template + opt-out line) and texts the owner a summary, then logs `lead.received` plus both `sms.outbound` events. Opt-out list is checked first.
- **Step 4, inbound SMS router** (`/api/twilio/sms`), in this order: (1) compliance keywords, (2) if `From` is the owner's cell, parse `DONE <number>` / `QUOTE <number>`, (3) otherwise it's a customer reply, which stops any active quote sequence. Commands from any other number are ignored as commands. Follow-ups are sent by a Vercel Cron job hitting `/api/cron/quote-followups` (bearer `CRON_SECRET`), only inside 9am–8pm in the client's timezone.
- **Step 5:** STOP-family keywords insert into `opt_outs`, START-family delete; HELP replies with the client's help text. Every send path checks `opt_outs` (step 2 already does).

## Open questions for you

1. **Customer replies.** When a caller replies to the missed-call text ("yes, I need a quote"), who sees it? The spec doesn't say. I'd suggest forwarding every customer text to the owner's cell as `(912) 555-1234: <message>`. The owner then calls or texts the customer back from their own phone, or later uses a `REPLY <number> <msg>` command so their cell stays private. Without this, replies go nowhere.
2. **Inactive clients.** Right now `active = false` still forwards calls, logs them, and only turns off automated texts. Should inactive instead mean "stop forwarding" too?
3. **Twilio account layout.** Week 1 assumes one Twilio account with a number per client. For billing separation you could move each client to a Twilio subaccount later; the code would then need the subaccount's auth token for signature checks.
