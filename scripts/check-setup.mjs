#!/usr/bin/env node
/**
 * Pre-flight check before placing a real test call. Verifies, without
 * making a call or writing to the database:
 *   1. env vars, 2. Supabase schema + the client row, 3. Twilio credentials
 *   and the number's webhooks, 4. the app is reachable through PUBLIC_BASE_URL
 *   and accepts a correctly signed Twilio request (and rejects an unsigned one).
 *
 * Usage (with `npm run dev` and ngrok running):
 *   npm run check:setup -- +19125550199
 */
import { createClient } from "@supabase/supabase-js";
import twilio from "twilio";

let failures = 0;
const ok = (msg) => console.log(`  ✅ ${msg}`);
const warn = (msg) => console.log(`  ⚠️  ${msg}`);
const bad = (msg, fix) => {
  failures += 1;
  console.log(`  ❌ ${msg}${fix ? `\n     -> ${fix}` : ""}`);
};
const section = (title) => console.log(`\n${title}`);

const number = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (!number || !/^\+[1-9]\d{7,14}$/.test(number)) {
  console.error("Usage: npm run check:setup -- +19125550199   (the client's Twilio number, E.164)");
  process.exit(1);
}

const env = process.env;
const baseUrl = env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");

// ── 1. Environment ──────────────────────────────────────────
section("1. Environment (.env.local)");
for (const key of [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
]) {
  if (env[key]) ok(key);
  else bad(`${key} is missing`, "copy .env.example to .env.local and fill it in");
}
if (baseUrl?.startsWith("https://")) ok(`PUBLIC_BASE_URL = ${baseUrl}`);
else bad("PUBLIC_BASE_URL must be your https ngrok URL", "run `ngrok http 3000`, paste the https URL, restart `npm run dev`");

// ── 2. Supabase ─────────────────────────────────────────────
section("2. Supabase");
let clientRow = null;
if (env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
  const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  for (const table of ["clients", "events", "opt_outs"]) {
    const { error } = await supabase.from(table).select("*", { head: true, count: "exact" });
    if (error) bad(`table ${table}: ${error.message}`, "apply supabase/migrations/*.sql (README: Local setup)");
    else ok(`table ${table} exists`);
  }

  const { data, error } = await supabase
    .from("clients")
    .select("id, business_name, owner_cell, twilio_number, screen_calls, ring_timeout_seconds, active")
    .eq("twilio_number", number)
    .maybeSingle();

  if (error) {
    bad(`client lookup failed: ${error.message}`);
  } else if (!data) {
    bad(`no client row has twilio_number = ${number}`, "insert one (README: Add a client)");
  } else {
    clientRow = data;
    ok(
      `client "${data.business_name}": owner ${data.owner_cell}, ring ${data.ring_timeout_seconds}s, ` +
        `screening ${data.screen_calls ? "on" : "off"}, ${data.active ? "active" : "INACTIVE (no texts will send)"}`,
    );
    if (data.owner_cell === data.twilio_number) bad("owner_cell equals twilio_number: calls would loop");
    if (!data.active) warn("client is inactive: calls forward but no text-back is sent");
  }
}

// ── 3. Twilio ───────────────────────────────────────────────
section("3. Twilio");
if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
  const tw = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
  try {
    const account = await tw.api.v2010.accounts(env.TWILIO_ACCOUNT_SID).fetch();
    ok(`credentials valid (${account.friendlyName}, ${account.type}, ${account.status})`);
    if (account.type === "Trial") {
      warn("trial account: you can only call/text numbers under Phone Numbers -> Verified Caller IDs");
    }

    const [incoming] = await tw.incomingPhoneNumbers.list({ phoneNumber: number, limit: 1 });
    if (!incoming) {
      bad(`${number} is not on this Twilio account`);
    } else {
      ok(`${number} found on the account`);
      if (!incoming.capabilities?.voice || !incoming.capabilities?.sms) {
        bad("number is missing voice or SMS capability");
      }
      const expect = [
        ["voiceUrl", `${baseUrl}/api/twilio/voice`],
        ["statusCallback", `${baseUrl}/api/twilio/voice/status`],
        ["smsUrl", `${baseUrl}/api/twilio/sms`],
      ];
      for (const [field, value] of expect) {
        if (incoming[field] === value) ok(`${field} -> ${value}`);
        else bad(`${field} is "${incoming[field] || ""}", expected ${value}`, `npm run twilio:configure -- ${number}`);
      }
      if (incoming.voiceApplicationSid) bad("a TwiML App is attached and overrides the voice URL");
      if (incoming.smsApplicationSid) bad("a TwiML App is attached and overrides the SMS URL");
      if (!incoming.voiceFallbackUrl) warn("no 'Primary handler fails' fallback (optional for testing, set it before go-live)");
    }
  } catch (error) {
    bad(`Twilio API error: ${error.message}`, "check TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN");
  }
}

// ── 4. App through the tunnel ───────────────────────────────
section("4. App reachable through PUBLIC_BASE_URL");
if (baseUrl) {
  // ngrok's free tier shows a browser warning page unless this header is sent.
  const headers = { "ngrok-skip-browser-warning": "1" };
  try {
    const home = await fetch(`${baseUrl}/`, { headers });
    if (home.ok) ok(`GET / -> ${home.status}`);
    else bad(`GET / -> ${home.status}`, "is `npm run dev` running and ngrok pointed at port 3000?");

    for (const route of ["/api/twilio/voice", "/api/twilio/sms"]) {
      const unsigned = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
        body: "To=%2B10000000000",
      });
      if (unsigned.status === 403) ok(`unsigned ${route} rejected with 403`);
      else bad(`unsigned ${route} returned ${unsigned.status}, expected 403`);
    }

    if (clientRow && env.TWILIO_AUTH_TOKEN) {
      // A signed request to the screening route: read-only, proves signature
      // validation with this URL plus the Supabase lookup inside the app.
      const url = `${baseUrl}/api/twilio/voice/screen?clientId=${clientRow.id}&parentCallSid=CApreflight`;
      const params = { CallSid: "CApreflightchild", AccountSid: env.TWILIO_ACCOUNT_SID ?? "" };
      const signature = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN, url, params);
      const signed = await fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
        body: new URLSearchParams(params),
      });
      const xml = await signed.text();
      if (signed.status === 200 && xml.includes(clientRow.business_name)) {
        ok("signed webhook accepted and the app read the client from Supabase");
      } else if (signed.status === 403) {
        bad(
          "signed webhook rejected (403): the URL the app sees doesn't match PUBLIC_BASE_URL",
          "make sure PUBLIC_BASE_URL is exactly the ngrok https URL and restart `npm run dev`",
        );
      } else {
        bad(`signed webhook returned ${signed.status}`, "check the `npm run dev` terminal for the error");
      }
    }
  } catch (error) {
    bad(`could not reach ${baseUrl}: ${error.message}`, "is ngrok running?");
  }
}

console.log(failures ? `\n${failures} problem(s) to fix before calling.\n` : "\nAll set. Place your test calls (docs/ngrok-test.md).\n");
process.exit(failures ? 1 : 0);
