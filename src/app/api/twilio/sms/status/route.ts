import { shouldUpdateDeliveryStatus } from "@/lib/sms/delivery-status";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";

export const runtime = "nodejs";

/** statusCallback on texts we send: record delivered / undelivered / failed. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params } = verified.webhook;

  const sid = params.MessageSid;
  const incoming = params.MessageStatus;
  if (!sid || !incoming) {
    return new Response(null, { status: 204 });
  }

  const supabase = createSupabaseAdminClient();
  const { data: event, error } = await supabase
    .from("events")
    .select("id, status, metadata")
    .eq("type", "sms.outbound")
    .eq("twilio_sid", sid)
    .maybeSingle();

  if (error) {
    console.error("SMS status lookup failed:", error.message);
    return new Response("Lookup failed", { status: 500 });
  }

  if (event && shouldUpdateDeliveryStatus(event.status, incoming)) {
    const metadata = {
      ...(event.metadata as Record<string, unknown>),
      ...(params.ErrorCode ? { error_code: params.ErrorCode } : {}),
    };
    const { error: updateError } = await supabase
      .from("events")
      .update({ status: incoming, metadata })
      .eq("id", event.id);

    if (updateError) {
      console.error("SMS status update failed:", updateError.message);
    }
  }

  return new Response(null, { status: 204 });
}
