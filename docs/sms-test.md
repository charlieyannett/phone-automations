# Testing #3–#5 with real texts (ngrok)

Real-world checks for the website lead reply (#3), the owner's `DONE` command (#4) and STOP/START/HELP (#5). Unit tests cover the logic; this checks Twilio, the carriers and Supabase end to end. Allow about 15 minutes.

Do the setup in [`ngrok-test.md`](ngrok-test.md) first (sections 1–3). `npm run twilio:configure` now also sets **A message comes in** to `/api/twilio/sms`. `check:setup` checks that too, so it must say **All set** again.

**One phone and no approved A2P registration?** Let a second number on the same Twilio account play the customer. Texts between two of your own Twilio numbers are delivered. Texts to outside phones fail with `30034` until registration is approved, and that includes the owner's cell. On the owner's cell you'll see `failed` with `30034` in `events` rather than receiving the text.

```bash
npm run test:text -- --from +1CUSTOMERTWILIONUMBER --to +1TWILIONUMBER --body HELP
```

It sends the text and prints any reply for 20 seconds.

## Reset between runs

```sql
delete from opt_outs where phone = '+1CUSTOMERPHONE';
delete from events
where contact_phone = '+1CUSTOMERPHONE'
  and type = 'sms.outbound'
  and metadata->>'purpose' in ('lead_reply', 'review_request', 'help_reply');
```

## Tests

| # | Do this | Customer gets | Expected `events` |
| --- | --- | --- | --- |
| 1 | Post a lead (below) with the customer number | "Hi Jane, thanks for contacting Test Plumbing! … Reply STOP to opt out." | `lead.received`, `sms.outbound` (`purpose` = `lead_reply`) → `delivered` |
| 2 | Post the same lead again | Nothing | `lead.received`, `sms.suppressed` (`reason` = `recently_texted`) |
| 3 | Customer texts `HELP` | The help text with the business number | `sms.inbound`, `optout.help`, `sms.outbound` (`help_reply`) |
| 4 | Customer texts `STOP` | **One** "you're unsubscribed" text, or Twilio's own; never two | `sms.inbound`, `optout.stop`, `sms.outbound` (`stop_confirmation`). Note whether it's `delivered` or `failed` with `21610`; that tells us whether Twilio's own STOP handling is on for this number |
| 5 | Reset only the `lead_reply` row, then post the lead again | Nothing | `lead.received`, `sms.suppressed` (`reason` = `opted_out`) |
| 6 | Customer texts `START` | "you're subscribed to texts again. Msg frequency varies…" | `optout.start`, `opt_outs` row gone |
| 7 | **From the owner's cell**, text `DONE` + the customer number | The review request with the review link | `sms.inbound`, `command.received` (`status` = `sent`), `sms.outbound` (`review_request`), then `sms.outbound` (`owner_notice`) to the owner |
| 8 | Owner texts `DONE 123` | Nothing | `command.received` (`status` = `invalid_number`), and an `owner_notice` explaining the format |
| 9 | Customer texts "Can you come Tuesday?" | Nothing. The **owner** gets "Text from (…): Can you come Tuesday? … Reply here to answer them." | `sms.inbound`, `sms.outbound` (`customer_forward`) to the owner |
| 10 | **Owner** replies "Yes, 10am works" to the business number | "Yes, 10am works", **from the business number** | `sms.inbound` (from the owner), `sms.outbound` (`owner_reply`, `routed_by` = `latest`) to the customer |
| 11 | Owner texts `<another number> Hi, it's us` | That other number gets "Hi, it's us" | `sms.outbound` (`owner_reply`, `routed_by` = `number`) |

Post a lead (replace the id with the test client's id):

```bash
curl -s -X POST https://YOUR-NGROK-URL/api/leads/CLIENT_ID -H 'content-type: application/json' -d '{"name":"Jane Doe","phone":"+1CUSTOMERPHONE","message":"Leaky sink"}'
```

It should print `{"ok":true}`.

## Look at what was logged

```sql
select created_at, type, contact_phone, status, left(body, 60) as body,
       metadata->>'purpose' as purpose,
       metadata->>'reason'  as reason,
       metadata->>'keyword' as keyword,
       metadata->>'error'   as error
from events
where created_at > now() - interval '30 minutes'
order by created_at;
```
