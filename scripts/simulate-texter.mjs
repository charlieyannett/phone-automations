#!/usr/bin/env node
/**
 * Play the "customer" in the texting tests when you only have one phone.
 * Twilio sends a text FROM another number on your account TO the client's
 * Twilio number, then shows any reply that comes back. Texts between two
 * numbers on the same Twilio account are delivered even before A2P 10DLC
 * registration is approved.
 *
 *   npm run test:text -- --from +18005550100 --to +15555550123 --body HELP
 *
 * Options:
 *   --wait N   how long to watch for replies, in seconds. Default 20.
 *
 * Reads TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN from .env.local.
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
const body = option("body");
const wait = Number(option("wait", "20"));
const e164 = /^\+[1-9]\d{7,14}$/;

if (!from || !e164.test(from)) fail("Pass --from <a number on your Twilio account>, e.g. --from +18005550100");
if (!to || !e164.test(to)) fail("Pass --to <the client's Twilio number>, e.g. --to +15555550123");
if (!body) fail('Pass --body "<text>", e.g. --body HELP');
if (!Number.isInteger(wait) || wait < 1 || wait > 300) fail("--wait must be 1-300 seconds");

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
if (!accountSid || !authToken) fail("Missing TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN in .env.local.");

const client = twilio(accountSid, authToken);
const startedAt = new Date(Date.now() - 5_000);
const message = await client.messages.create({ from, to, body });
console.log(`\n💬 ${from} -> ${to}: ${JSON.stringify(body)}  (${message.sid})`);
console.log(`   Watching ${wait}s for replies to ${from}...\n`);

const seen = new Set();
const deadline = Date.now() + wait * 1000;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const replies = await client.messages.list({ from: to, to: from, dateSentAfter: startedAt, limit: 20 });
  for (const reply of replies.reverse()) {
    if (seen.has(reply.sid)) continue;
    seen.add(reply.sid);
    console.log(`   ↩︎  ${reply.status.padEnd(11)} ${JSON.stringify(reply.body)}`);
  }
}

console.log(seen.size ? `\n${seen.size} repl${seen.size === 1 ? "y" : "ies"}.\n` : "\nNo reply.\n");
