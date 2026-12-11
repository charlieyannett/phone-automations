import { describe, expect, it } from "vitest";

import { buildSystemPrompt, buildUserPrompt, MAX_AI_TURNS, parseDecision } from "@/lib/ai/assistant";
import { readAiProfile } from "@/lib/ai/profile";

import { makeClient } from "./fixtures";

const client = makeClient({
  ai_enabled: true,
  ai_profile: {
    owner_name: "Mike",
    about: "Family-owned plumbing company.",
    service_area: "Savannah and Pooler",
    hours: "Mon-Fri 8-5",
    questions: ["What's the problem?", "What's the address?"],
  },
});

describe("buildSystemPrompt", () => {
  const prompt = buildSystemPrompt(client);

  it("includes the business facts, the owner's name and the questions to ask", () => {
    expect(prompt).toContain("Business: Coastal Plumbing");
    expect(prompt).toContain("Service area: Savannah and Pooler");
    expect(prompt).toContain("Hours: Mon-Fri 8-5");
    expect(prompt).toContain("1. What's the problem?\n2. What's the address?");
    expect(prompt).toContain("hand the conversation to Mike");
  });

  it("leaves out fields the client didn't fill in", () => {
    expect(prompt).not.toContain("Pricing:");
  });

  it("falls back to generic questions and 'the owner'", () => {
    const bare = buildSystemPrompt(makeClient({ ai_profile: {} }));
    expect(bare).toContain("What do they need help with?");
    expect(bare).toContain("hand the conversation to the owner");
  });

  it("is the same for every message, so it can be cached", () => {
    expect(buildSystemPrompt(client)).toBe(prompt);
  });
});

describe("buildUserPrompt", () => {
  const transcript = [
    { from: "business" as const, text: "Hi, this is Coastal Plumbing. Sorry we missed your call!" },
    { from: "customer" as const, text: "My water heater\\nis leaking" },
  ];

  it("lays out the conversation as data", () => {
    const prompt = buildUserPrompt({ client, transcript, aiTurns: 0 });
    expect(prompt).toContain("Business: Hi, this is Coastal Plumbing.");
    expect(prompt).toContain("Customer: My water heater\\nis leaking");
    expect(prompt).toContain("Decide the business's next text.");
  });

  it("tells it to hand off on its last turn", () => {
    expect(buildUserPrompt({ client, transcript, aiTurns: MAX_AI_TURNS - 1 })).toContain("Hand off now");
  });
});

describe("parseDecision", () => {
  const valid = { action: "handoff", message: "Mike will call you shortly.", summary: "Leaking water heater", urgent: true, label: "" };

  it("accepts a well-formed answer and fills in a missing label", () => {
    expect(parseDecision(JSON.stringify(valid))).toEqual({ ...valid, label: "New lead" });
  });

  it.each([
    ["not JSON", "hello"],
    ["unknown action", JSON.stringify({ ...valid, action: "book" })],
    ["empty message", JSON.stringify({ ...valid, message: " " })],
    ["message too long for a text", JSON.stringify({ ...valid, message: "x".repeat(481) })],
  ])("rejects %s", (_label, json) => {
    expect(() => parseDecision(json)).toThrow();
  });
});

describe("readAiProfile", () => {
  it("keeps only well-formed fields", () => {
    expect(readAiProfile({ about: "  Plumbing ", hours: 9, questions: ["Where?", "", 3], extra: "x" })).toEqual({
      about: "Plumbing",
      questions: ["Where?"],
    });
  });

  it.each([null, "text", [1, 2]])("treats %j as empty", (value) => {
    expect(Object.values(readAiProfile(value)).filter(Boolean)).toEqual([]);
  });
});
