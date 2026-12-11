import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { logEvent } from "@/lib/events/log";
import { liveMessagingDeps } from "@/lib/sms/deps";
import { handleInboundSms } from "@/lib/sms/inbound";
import { emptyMessagingTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";
// The assistant waits up to 10 s for Claude; leave headroom.
export const maxDuration = 30;

/**
 * Number -> "A message comes in": STOP / START / HELP, owner commands and
 * replies, and customer texts (answered by the AI assistant or forwarded).
 */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params, baseUrl } = verified.webhook;

  // Always answer Twilio with empty TwiML: replies go out through the REST
  // API, and an error status would make Twilio retry or hit the fallback.
  const done = () => twimlResponse(emptyMessagingTwiml());

  if (!params.MessageSid) {
    return done();
  }

  let clientId: string | null = null;
  try {
    const client = await getClientByTwilioNumber(params.To ?? "");
    if (!client) {
      console.warn(`Inbound SMS to ${params.To}: no client owns this number.`);
      return done();
    }
    clientId = client.id;

    await handleInboundSms(
      {
        client,
        messageSid: params.MessageSid,
        fromRaw: params.From ?? null,
        body: params.Body ?? "",
        mediaCount: Number.parseInt(params.NumMedia ?? "0", 10) || 0,
        smsStatusCallbackUrl: `${baseUrl}/api/twilio/sms/status`,
        publicBaseUrl: baseUrl,
      },
      liveMessagingDeps,
    );
  } catch (error) {
    console.error("Inbound SMS handling failed:", error);
    if (clientId) {
      await logEvent({
        client_id: clientId,
        type: "system.error",
        twilio_sid: params.MessageSid,
        body: error instanceof Error ? error.message : String(error),
        metadata: { stage: "inbound_sms" },
      });
    }
  }

  return done();
}
