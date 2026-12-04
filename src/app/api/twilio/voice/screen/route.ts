import { buildScreenTwiml } from "@/lib/calls/forward";
import { getClientById } from "@/lib/clients/repository";
import { hangupTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";
import { isUuid } from "@/lib/validation";

export const runtime = "nodejs";

/** <Number url>: played to the owner on a screened call before connecting. */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }

  const query = new URL(request.url).searchParams;
  const clientId = query.get("clientId") ?? "";
  const parentCallSid = query.get("parentCallSid") ?? "";
  const client = isUuid(clientId) ? await getClientById(clientId) : null;

  if (!client || !parentCallSid) {
    return twimlResponse(hangupTwiml());
  }
  return twimlResponse(buildScreenTwiml(client, parentCallSid));
}
