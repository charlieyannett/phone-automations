import { buildBridgeDialTwiml, buildBridgePromptTwiml } from "@/lib/calls/bridge";
import { getClientById } from "@/lib/clients/repository";
import { isTextablePhone, normalizePhone } from "@/lib/phone";
import { hangupTwiml, twimlResponse } from "@/lib/twilio/twiml";
import { verifyTwilioWebhook } from "@/lib/twilio/webhook";
import { isUuid } from "@/lib/validation";

export const runtime = "nodejs";

/**
 * The owner answered a call placed by their CALL command. First ask them to
 * press 1; then connect them to the customer, showing the business number.
 */
export async function POST(request: Request) {
  const verified = await verifyTwilioWebhook(request);
  if (!verified.ok) {
    return verified.response;
  }
  const { params } = verified.webhook;

  const query = new URL(request.url).searchParams;
  const clientId = query.get("clientId") ?? "";
  const to = normalizePhone(query.get("to"));
  if (!isUuid(clientId) || !to || !isTextablePhone(to)) {
    return twimlResponse(hangupTwiml());
  }

  const client = await getClientById(clientId);
  if (!client || to === normalizePhone(client.owner_cell)) {
    return twimlResponse(hangupTwiml());
  }

  if (params.Digits === undefined) {
    return twimlResponse(buildBridgePromptTwiml(client.id, to));
  }
  return twimlResponse(params.Digits === "1" ? buildBridgeDialTwiml(client, to) : hangupTwiml());
}
