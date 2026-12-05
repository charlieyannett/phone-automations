import { getTwilioClient } from "./client";

export type SendSmsInput = {
  to: string;
  /** Always the client's own Twilio number, so replies come back to the right tenant. */
  from: string;
  body: string;
  /** Absolute URL for delivery-status callbacks. */
  statusCallback?: string;
};

export type SendSmsResult =
  | { status: "sent"; sid: string; twilioStatus: string; error: null }
  | { status: "failed" | "skipped"; sid: null; twilioStatus: null; error: string; errorCode?: number };

export async function sendSms(input: SendSmsInput): Promise<SendSmsResult> {
  const client = getTwilioClient();

  if (!client) {
    return {
      status: "skipped",
      sid: null,
      twilioStatus: null,
      error: "Twilio environment variables are not configured.",
    };
  }

  try {
    const message = await client.messages.create({
      to: input.to,
      from: input.from,
      body: input.body,
      ...(input.statusCallback ? { statusCallback: input.statusCallback } : {}),
    });

    return { status: "sent", sid: message.sid, twilioStatus: message.status, error: null };
  } catch (error) {
    const code = (error as { code?: number })?.code;
    const message = error instanceof Error ? error.message : "Unable to send SMS message.";
    return {
      status: "failed",
      sid: null,
      twilioStatus: null,
      error: code ? `Twilio ${code}: ${message}` : message,
      ...(code ? { errorCode: code } : {}),
    };
  }
}
