import { liveMissedCallDeps } from "@/lib/calls/deps";
import { handleCallOutcome } from "@/lib/calls/missed-call";
import { getClientByTwilioNumber } from "@/lib/clients/repository";
import { hasCallOutcome, logEvent } from "@/lib/events/log";
import { wasForwardedLegAnswered } from "@/lib/twilio/calls";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

const FINAL_CALL_STATUSES = new Set(["completed", "busy", "no-answer", "failed", "canceled"]);

/**
 * Twilio number -> "Call status changes". Safety net: if the call ended
 * without the <Dial> action recording an outcome (e.g. the caller hung up
 * while it was still ringing), work it out from the forwarded leg instead.
 */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params, baseUrl } = verified.webhook;

  const callSid = params.CallSid;
  if (!callSid || !FINAL_CALL_STATUSES.has(params.CallStatus ?? "")) {
    return new Response(null, { status: 204 });
  }

  const client = await getClientByTwilioNumber(params.To ?? "");
  if (!client || (await hasCallOutcome(client.id, callSid))) {
    return new Response(null, { status: 204 });
  }

  try {
    const forwardedLegAnswered = await wasForwardedLegAnswered(callSid);
    if (forwardedLegAnswered === null) {
      throw new Error("Could not look up the forwarded call leg (Twilio not configured).");
    }

    await handleCallOutcome(
      {
        client,
        callSid,
        callerRaw: params.From ?? null,
        source: "status_callback",
        forwardedLegAnswered,
        smsStatusCallbackUrl: `${baseUrl}/api/twilio/sms/status`,
      },
      liveMissedCallDeps,
    );
  } catch (error) {
    console.error("Call status fallback failed:", error);
    await logEvent({
      client_id: client.id,
      type: "system.error",
      twilio_sid: callSid,
      body: error instanceof Error ? error.message : String(error),
      metadata: { stage: "call_status_fallback" },
    });
  }

  return new Response(null, { status: 204 });
}
