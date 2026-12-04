import { describe, expect, it } from "vitest";

import { formatPhoneForDisplay, isTextablePhone, normalizePhone } from "@/lib/phone";

describe("normalizePhone", () => {
  it.each([
    ["9125551234", "+19125551234"],
    ["(912) 555-1234", "+19125551234"],
    ["1-912-555-1234", "+19125551234"],
    ["+19125551234", "+19125551234"],
    ["+44 20 7946 0958", "+442079460958"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each([null, undefined, "", "anonymous", "12345", "+0123456789"])("rejects %s", (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});

describe("isTextablePhone", () => {
  it("accepts real US numbers", () => {
    expect(isTextablePhone("+19125551234")).toBe(true);
    expect(isTextablePhone("9125551234")).toBe(true);
  });

  it.each([
    ["withheld: ANONYMOUS", "+266696687"],
    ["withheld: RESTRICTED", "+7378742833"],
    ["withheld: BLOCKED", "+2562533"],
    ["withheld: UNAVAILABLE", "+8656696"],
    ["anonymous text", "anonymous"],
    ["non-US", "+442079460958"],
    ["area code starting with 1", "+11125551234"],
    ["exchange starting with 0", "+19120551234"],
  ])("rejects %s", (_, input) => {
    expect(isTextablePhone(input)).toBe(false);
  });
});

describe("formatPhoneForDisplay", () => {
  it("formats US numbers", () => {
    expect(formatPhoneForDisplay("+19125551234")).toBe("(912) 555-1234");
  });
});
