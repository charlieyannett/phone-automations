#!/usr/bin/env node
/**
 * Point one client's Twilio number at this app. Re-run it whenever your
 * ngrok URL changes. Safe to re-run: it only sets the fields below.
 *
 *   A call comes in     -> {PUBLIC_BASE_URL}/api/twilio/voice          (POST)
 *   Call status changes -> {PUBLIC_BASE_URL}/api/twilio/voice/status   (POST)
 *   A message comes in  -> {PUBLIC_BASE_URL}/api/twilio/sms            (POST)
 *
 * Usage (reads TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, PUBLIC_BASE_URL from .env.local):
 *   npm run twilio:configure -- +19125550199
 *   npm run twilio:configure -- +19125550199 --dry-run
 */
import twilio from "twilio";

function fail(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const number = args.find((arg) => !arg.startsWith("--"));

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const baseUrl = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");

if (!number || !/^\+[1-9]\d{7,14}$/.test(number)) fail("Pass the client's Twilio number in E.164, e.g. +19125550199");
if (!accountSid || !authToken) fail("Missing TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN in .env.local.");
if (!baseUrl || !baseUrl.startsWith("https://")) {
  fail("Set PUBLIC_BASE_URL in .env.local to your https ngrok (or production) URL, then restart `npm run dev`.");
}

const client = twilio(accountSid, authToken);
const [incoming] = await client.incomingPhoneNumbers.list({ phoneNumber: number, limit: 1 });
if (!incoming) fail(`${number} is not a number on Twilio account ${accountSid}.`);

const desired = {
  voiceUrl: `${baseUrl}/api/twilio/voice`,
  voiceMethod: "POST",
  statusCallback: `${baseUrl}/api/twilio/voice/status`,
  statusCallbackMethod: "POST",
  smsUrl: `${baseUrl}/api/twilio/sms`,
  smsMethod: "POST",
};

console.log(`\n${incoming.phoneNumber} (${incoming.friendlyName})`);
for (const [key, value] of Object.entries(desired)) {
  const current = incoming[key] || "(empty)";
  console.log(`  ${key.padEnd(20)} ${current === value ? "✓" : `${current}  ->  ${value}`}`);
}

if (incoming.voiceApplicationSid) {
  console.warn(
    `\n⚠️  This number uses TwiML App ${incoming.voiceApplicationSid}, which overrides the voice URL.` +
      "\n   Remove it in the console (Voice Configuration -> Configure with: Webhook) or calls won't reach this app.",
  );
}
if (incoming.smsApplicationSid) {
  console.warn(
    `\n⚠️  This number uses TwiML App ${incoming.smsApplicationSid} for messaging, which overrides the SMS URL.` +
      "\n   Remove it in the console (Messaging Configuration -> Webhook) or texts won't reach this app.",
  );
}
if (incoming.trunkSid) {
  console.warn(`\n⚠️  This number is attached to SIP trunk ${incoming.trunkSid}; calls go to the trunk, not this app.`);
}
if (!incoming.voiceFallbackUrl) {
  console.warn(
    "\n⚠️  No 'Primary handler fails' fallback is set. Add a TwiML Bin that dials the owner (see README)" +
      "\n   so calls still ring through if the app is down.",
  );
}

if (dryRun) {
  console.log("\nDry run: nothing changed.\n");
  process.exit(0);
}

await client.incomingPhoneNumbers(incoming.sid).update(desired);
console.log("\n✅ Updated. Next: npm run check:setup -- " + number + "\n");
