# Real-call test results: missed-call text-back (#2)

Run on 2026-12-05 through ngrok, following [ngrok-test.md](ngrok-test.md). Phone numbers are left out.

**Setup with one phone:** the owner phone was the tester's cell. A second number on the same Twilio account played the customer, using `npm run test:call` ([scripts/simulate-caller.mjs](../scripts/simulate-caller.mjs)). Tests 8 and 9 used the cell as the customer. Texts between two numbers on the same Twilio account were delivered. Texts to outside phones are still blocked with error 30034 until the A2P campaign or toll-free verification is approved.

| # | Test | Result | What was logged |
|---|------|--------|-----------------|
| 1 | Owner answers, presses 1 | PASS | `call.owner_accepted`, `call.answered` (`dial_action`). No text. Owner saw the real caller ID and heard the prompt. |
| 2 | Owner doesn't answer | PASS | `call.missed` (`dial_action`, `dial_call_status=completed`, `owner_accepted=false`) + `sms.outbound` delivered. See finding 1. |
| 3 | Owner declines | PASS | Carrier sent the decline straight to voicemail (~6 s): `completed`, `owner_accepted=false`. `call.missed` + text delivered. |
| 4 | Owner answers, doesn't press 1 | PASS | `call.missed` (`completed`, `owner_accepted=false`) + text delivered. |
| 5 | Real voicemail | PASS (covered by 2) | Voicemail answered the owner leg in test 2. |
| 6 | **Caller hangs up while ringing** | PASS | **`source = dial_action`** (`dial_call_status=no-answer`). Exactly one `call.missed` and one `sms.outbound`. The status callback added no duplicate. |
| 7 | Second missed call within 12 h | PASS | `call.missed` + `sms.suppressed` (`reason=recently_texted`). No second text. |
| 8 | Withheld caller ID (`*67`) | PASS | Twilio sends `From = "Anonymous"`, stored as `metadata.from_raw` with `contact_phone` null. `sms.suppressed` (`reason=caller_not_textable`). |
| 9 | Customer texts `HELP` | OBSERVED | Twilio received it and sent **no automatic reply** and raised no alert. #5 must send the HELP reply itself. |

Extra: the first `*67` attempt didn't hide the number, so the owner's own cell called the line. The app logged `sms.suppressed` with `reason=caller_is_owner`, so the owner-calls-own-line guard works.

## Findings

1. **Carrier voicemail answers before the ring timeout.** On the tester's carrier, voicemail picked up the owner leg at about 18 s, before the 20 s `ring_timeout_seconds`. A decline also goes to voicemail. Either way Twilio reports `DialCallStatus=completed`, not `no-answer` or `busy`. **Screening is what makes these calls count as missed.** If a client turns screening off, their ring timeout has to be shorter than their voicemail pickup (about 15 s or less). Otherwise missed calls look answered and no text is sent.
2. **Caller hang-up is reported to `dial-status`** (`dial_action`), not only to the status callback. The dedupe held: one text.
3. **Withheld callers arrive as `"Anonymous"`.**
4. **Twilio sends no automatic HELP reply** for this number. STOP/HELP handling (#5) has to come from the app.

## Press-1 consent (2026-12-05, commit 3d4ccd9)

Carriers don't count a call as consent to text, so missed callers are now asked to press 1. Tested with `npm run test:call` (a second Twilio number as the caller, owner's phone left to ring out to voicemail):

| Test | Result | What happened |
| --- | --- | --- |
| Caller presses 1 at the prompt (`--press 1`) | PASS | `call.missed` (`dial_action`, `owner_accepted` false), then `sms.outbound` → `delivered`, with `metadata.consent` = keypress `1`, the prompt text and the time. |
| Caller presses nothing | PASS | `call.missed`, then after the 8 s wait `sms.suppressed` (`reason` = `no_consent`, `asked` = true). No text. |
| Owner answers and presses 1 at the screening prompt | PASS | `call.owner_accepted`, `call.answered`. No prompt to the caller, no text. |

## Before go-live

- Get the A2P 10DLC campaign (or toll-free verification) approved; until then texts to real customers fail with 30034.
- Set a voice fallback URL (e.g. a TwiML Bin) so callers hear something if the app is down.
