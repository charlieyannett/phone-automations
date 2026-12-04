import { describe, expect, it } from "vitest";

import { decideCallOutcome, getStaticTextBackBlocker } from "@/lib/calls/outcome";

import { makeClient } from "./fixtures";

describe("decideCallOutcome (Dial action)", () => {
  it.each([
    ["completed", "answered"],
    ["answered", "answered"],
    ["COMPLETED", "answered"],
    ["no-answer", "missed"],
    ["busy", "missed"],
    ["failed", "missed"],
    ["canceled", "missed"],
    ["something-new", "missed"],
  ] as const)("DialCallStatus=%s -> %s", (dialCallStatus, expected) => {
    expect(decideCallOutcome({ dialCallStatus, screening: false, ownerAccepted: false })).toBe(expected);
  });

  it("with screening, a connected call the owner didn't accept (voicemail) is missed", () => {
    expect(decideCallOutcome({ dialCallStatus: "completed", screening: true, ownerAccepted: false })).toBe("missed");
  });

  it("with screening, a connected call the owner accepted is answered", () => {
    expect(decideCallOutcome({ dialCallStatus: "completed", screening: true, ownerAccepted: true })).toBe("answered");
  });

  it("owner acceptance alone doesn't make a failed dial answered", () => {
    expect(decideCallOutcome({ dialCallStatus: "no-answer", screening: true, ownerAccepted: true })).toBe("missed");
  });
});

describe("decideCallOutcome (status-callback fallback)", () => {
  it("uses the forwarded leg when there is no DialCallStatus", () => {
    expect(decideCallOutcome({ forwardedLegAnswered: true, screening: false, ownerAccepted: false })).toBe("answered");
    expect(decideCallOutcome({ forwardedLegAnswered: false, screening: false, ownerAccepted: false })).toBe("missed");
  });

  it("treats an unknown leg state as missed", () => {
    expect(decideCallOutcome({ forwardedLegAnswered: null, screening: false, ownerAccepted: false })).toBe("missed");
  });
});

describe("getStaticTextBackBlocker", () => {
  const client = makeClient();

  it("allows a normal caller", () => {
    expect(getStaticTextBackBlocker(client, "+19125551234")).toBeNull();
  });

  it("blocks when the client is inactive", () => {
    expect(getStaticTextBackBlocker(makeClient({ active: false }), "+19125551234")).toBe("client_inactive");
  });

  it("blocks withheld and missing caller IDs", () => {
    expect(getStaticTextBackBlocker(client, "+266696687")).toBe("caller_not_textable");
    expect(getStaticTextBackBlocker(client, null)).toBe("caller_not_textable");
  });

  it("blocks the owner calling their own business line", () => {
    expect(getStaticTextBackBlocker(client, "(912) 555-0100")).toBe("caller_is_owner");
  });
});
