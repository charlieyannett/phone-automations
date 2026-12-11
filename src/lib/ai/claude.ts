import Anthropic from "@anthropic-ai/sdk";

import {
  buildSystemPrompt,
  buildUserPrompt,
  DECISION_JSON_SCHEMA,
  parseDecision,
  type AskAssistant,
} from "./assistant";

export const ASSISTANT_MODEL = "claude-opus-5-5";

/**
 * Twilio gives a text webhook 15 s. One try, capped at 10 s, leaves room to
 * send the reply; on a timeout the customer's text is forwarded to the owner
 * instead, so nothing is lost.
 */
export const ASSISTANT_TIMEOUT_MS = 10_000;

let client: Anthropic | null = null;

function getClient(): Anthropic {
  // Reads ANTHROPIC_API_KEY (set in Vercel and .env.local).
  client ??= new Anthropic({ timeout: ASSISTANT_TIMEOUT_MS, maxRetries: 0 });
  return client;
}

/** Ask Claude what to text the customer next. Throws if there's no usable answer. */
export const askClaudeAssistant: AskAssistant = async (request) => {
  const response = await getClient().beta.messages.create({
    model: ASSISTANT_MODEL,
    max_tokens: 4000,
    // Short chat replies: low effort keeps them quick.
    output_config: {
      effort: "low",
      format: { type: "json_schema", schema: DECISION_JSON_SCHEMA },
    },
    // If a safety classifier declines, retry on a fallback model instead of
    // failing the customer's text.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: buildSystemPrompt(request.client), cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: buildUserPrompt(request) }],
  });

  if (response.stop_reason === "refusal") {
    throw new Error(`Assistant declined (${response.stop_details?.category ?? "no category"})`);
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("Assistant ran out of tokens before answering");
  }

  const text = response.content.find((block) => block.type === "text");
  if (!text || text.type !== "text") {
    throw new Error("Assistant returned no text");
  }
  return parseDecision(text.text);
};
