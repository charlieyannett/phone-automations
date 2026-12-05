import { describe, expect, it } from "vitest";

import { buildForwardTwiml, buildMissedCallTwiml, buildScreenTwiml, buildTextConsentTwiml } from "@/lib/calls/forward";

import { makeClient } from "./fixtures";

describe("buildForwardTwiml", () => {
  it("rings the owner's cell with the client's timeout and reports to dial-status", () => {
    const xml = buildForwardTwiml(makeClient(), { callSid: "CA123", from: "+19125551234" }).toString();

    expect(xml).toContain('timeout="20"');
    expect(xml).toContain('action="/api/twilio/voice/dial-status"');
    expect(xml).toContain('answerOnBridge="true"');
    expect(xml).toContain('callerId="+19125551234"');
    expect(xml).toContain("<Number>+19125550100</Number>");
  });

  it("omits callerId for withheld callers", () => {
    const xml = buildForwardTwiml(makeClient(), { callSid: "CA123", from: "+266696687" }).toString();
    expect(xml).not.toContain("callerId");
  });

  it("adds the screening URL when screening is on", () => {
    const client = makeClient({ screen_calls: true, ring_timeout_seconds: 18 });
    const xml = buildForwardTwiml(client, { callSid: "CA123", from: "+19125551234" }).toString();

    expect(xml).toContain('timeout="18"');
    expect(xml).toContain(
      `url="/api/twilio/voice/screen?clientId=${client.id}&amp;parentCallSid=CA123"`,
    );
  });
});

describe("buildScreenTwiml", () => {
  it("asks the owner to press 1 and hangs up otherwise", () => {
    const xml = buildScreenTwiml(makeClient(), "CA123").toString();

    expect(xml).toContain('numDigits="1"');
    expect(xml).toContain("Call for Coastal Plumbing. Press 1 to accept.");
    expect(xml).toMatch(/<\/Gather><Hangup\/><\/Response>$/);
  });
});

describe("buildTextConsentTwiml", () => {
  it("asks the caller to press 1, with rates disclosed, and posts even when nothing is pressed", () => {
    const xml = buildTextConsentTwiml(makeClient()).toString();

    expect(xml).toContain('numDigits="1"');
    expect(xml).toContain('actionOnEmptyResult="true"');
    expect(xml).toContain('action="/api/twilio/voice/text-consent"');
    expect(xml).toContain("Press 1 and we'll text you at this number");
    expect(xml).toContain("Message and data rates may apply.");
    expect(xml).toMatch(/<\/Gather><Say>.*<\/Say><Hangup\/><\/Response>$/);
  });
});

describe("buildMissedCallTwiml", () => {
  it("confirms the text was sent, then hangs up", () => {
    const xml = buildMissedCallTwiml(makeClient(), true).toString();
    expect(xml).toContain("sent you a text");
    expect(xml).toContain("<Hangup/>");
  });

  it("does not promise a text that wasn't sent", () => {
    expect(buildMissedCallTwiml(makeClient(), false).toString()).not.toContain("text");
  });
});
