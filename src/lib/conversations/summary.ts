import { forAssistant, MAX_AI_TURNS, type AskAssistant, type TranscriptLine } from "@/lib/ai/assistant";
import type { Client } from "@/lib/clients/types";
import type { NewEvent } from "@/lib/events/types";

/** What the customer said, in their own words: used when Claude can't summarize. */
export function fallbackSummary(transcript: TranscriptLine[]): string {
  const said = transcript
    .filter((line) => line.from === "customer")
    .map((line) => line.text.replace(/\s+/g, " ").trim())
    .join(" / ");
  return said ? `They said: "${said.slice(0, 400)}"` : "They stopped replying.";
}

/**
 * A summary of the conversation for the owner, from Claude when allowed
 * (asking on the assistant's "last turn" makes it hand off), else the
 * customer's own words. Never throws. Nothing is sent to the customer.
 */
export async function summarizeForOwner(
  input: { client: Client; phone: string; transcript: TranscriptLine[]; useClaude: boolean },
  deps: { askAssistant: AskAssistant; logEvent(event: NewEvent): Promise<void> },
): Promise<{ summary: string; label: string }> {
  const fallback = { summary: fallbackSummary(input.transcript), label: "Lead" };
  if (!input.useClaude) {
    return fallback;
  }
  try {
    const decision = await deps.askAssistant({
      client: input.client,
      transcript: forAssistant(input.transcript),
      aiTurns: MAX_AI_TURNS - 1,
    });
    return { summary: decision.summary || fallback.summary, label: decision.label || fallback.label };
  } catch (error) {
    await deps.logEvent({
      client_id: input.client.id,
      type: "system.error",
      contact_phone: input.phone,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "owner_summary" },
    });
    return fallback;
  }
}
