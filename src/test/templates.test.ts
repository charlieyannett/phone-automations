import { describe, expect, it } from "vitest";

import { DEFAULT_TEMPLATES, getTemplate, renderTemplate, withOptOutFooter } from "@/lib/templates";

import { makeClient } from "./fixtures";

describe("templates", () => {
  it("uses the client's override when set", () => {
    const client = makeClient({ templates: { missed_call: "Custom {business_name}" } });
    expect(getTemplate(client, "missed_call")).toBe("Custom {business_name}");
  });

  it("falls back to the default for missing or blank overrides", () => {
    expect(getTemplate(makeClient({ templates: { missed_call: "  " } }), "missed_call")).toBe(
      DEFAULT_TEMPLATES.missed_call,
    );
    expect(getTemplate(makeClient({ templates: { missed_call: 42 } }), "missed_call")).toBe(DEFAULT_TEMPLATES.missed_call);
  });

  it("fills placeholders and blanks unknown ones", () => {
    expect(renderTemplate("Hi {name}, {business_name} here. {unknown}", { business_name: "Coastal" })).toBe(
      "Hi, Coastal here.",
    );
  });

  it("adds the opt-out line only when STOP isn't already mentioned", () => {
    expect(withOptOutFooter("Hello.")).toBe("Hello. Reply STOP to opt out.");
    expect(withOptOutFooter("Hello. Text STOP to end.")).toBe("Hello. Text STOP to end.");
  });
});
