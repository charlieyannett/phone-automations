#!/usr/bin/env node
/**
 * Play the "customer" in the real-call tests when you only have one phone.
 * Twilio places a call FROM another number on your account (e.g. a toll-free
 * number) TO the client's Twilio number, so the app rings the owner's cell
 * exactly as it would for a real caller.
 *
 *   npm run test:call -- --from +18005550100 --to +15555550123
 *   npm run test:call -- --from +18005550100 --to +15555550123 --hangup-after 8   # test 6
 *
 * Options:
 *   --hangup-after N  give up after N seconds if nobody has answered yet
 *                     (the caller hangs up while it's still ringing). Default 120.
 *   --hold N          once the call is answered (owner, or our missed-call prompt),
 *                     stay on the line N seconds, then hang up. Default 30.
 *   --press D         once answered, press key D (e.g. 1 to accept the missed-call
 *                     text), then stay on for --hold seconds.
 *   --press-after N   seconds to wait before pressing. Default 4.
 *
 * Prints how the call ended. Reads TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN from .env.local.
 */
import twilio from "twilio";

function fail(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

function option(name, fallback) {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
}

const from = option("from");
const to = option("to");
const hangupAfter = Number(option("hangup-after", "120"));
const hold = Number(option("hold", "30"));
const press = option("press");
const pressAfter = Number(option("press-after", "4"));
const e164 = /^\+[1-9]\d{7,14}$/;

if (!from || !e164.test(from)) fail("Pass --from <a number on your Twilio account>, e.g. --from +18005550100");
if (!to || !e164.test(to)) fail("Pass --to <the client's Twilio number>, e.g. --to +15555550123");
if (!Number.isInteger(hangupAfter) || hangupAfter < 5 || hangupAfter > 600) fail("--hangup-after must be 5-600 seconds");
if (!Number.isInteger(hold) || hold < 1 || hold > 600) fail("--hold must be 1-600 seconds");
if (press !== undefined && !/^[0-9*#]$/.test(press)) fail("--press must be one key: 0-9, * or #");
if (!Number.isInteger(pressAfter) || pressAfter < 1 || pressAfter > 60) fail("--press-after must be 1-60 seconds");

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
if (!accountSid || !authToken) fail("Missing TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN in .env.local.");

const client = twilio(accountSid, authToken);
const call = await client.calls.create({
  from,
  to,
  timeout: hangupAfter,
  twiml: press
    ? `<Response><Pause length="${pressAfter}"/><Play digits="${press}"/><Pause length="${hold}"/><Hangup/></Response>`
    : `<Response><Pause length="${hold}"/><Hangup/></Response>`,
});

console.log(`\n📞 Calling ${to} from ${from}  (call ${call.sid})`);
console.log(`   Gives up after ${hangupAfter}s of ringing; stays ${hold}s once answered.`);
console.log(press ? `   Presses ${press} ${pressAfter}s after it's answered.\n` : "   Presses nothing.\n");

const finished = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);
let last = "";
const started = Date.now();
for (;;) {
  const current = await client.calls(call.sid).fetch();
  if (current.status !== last) {
    console.log(`   ${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s  ${current.status}`);
    last = current.status;
  }
  if (finished.has(current.status)) {
    console.log(`\nCall ended: ${current.status}, ${current.duration ?? 0}s connected.\n`);
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
