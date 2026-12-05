import { describe, expect, it } from "vitest";

import { classifyKeyword } from "@/lib/compliance/keywords";

describe("classifyKeyword", () => {
  it.each([
    ["STOP", "stop"],
    ["stop", "stop"],
    ["  Stop. ", "stop"],
    ["unsubscribe", "stop"],
    ["Cancel", "stop"],
    ["END", "stop"],
    ["quit!", "stop"],
    ["STOPALL", "stop"],
    ["revoke", "stop"],
    ["start", "start"],
    ["UNSTOP", "start"],
    ["help", "help"],
    ["Help?", "help"],
    ["info", "help"],
    ["yes", "yes"],
  ])("%j -> %s", (body, kind) => {
    expect(classifyKeyword(body)?.kind).toBe(kind);
  });

  it.each(["stop calling me", "Please stop", "help me with my sink", "Yes, Tuesday works", "", "   ", "DONE 9125551234"])(
    "%j is an ordinary message",
    (body) => {
      expect(classifyKeyword(body)).toBeNull();
    },
  );

  it("reports the matched word in upper case", () => {
    expect(classifyKeyword(" quit ")).toEqual({ kind: "stop", word: "QUIT" });
  });
});
