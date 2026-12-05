import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeClient } from "./fixtures";

const client = makeClient();

const handleLead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/leads/lead-reply", () => ({ handleLead }));
vi.mock("@/lib/sms/deps", () => ({ liveMessagingDeps: {} }));
vi.mock("@/lib/events/log", () => ({ logEvent: vi.fn() }));
vi.mock("@/lib/clients/repository", () => ({
  getClientById: vi.fn(async (id: string) => (id === client.id ? client : null)),
}));

const { POST, OPTIONS } = await import("@/app/api/leads/[clientId]/route");

let ip = 0;

function post(body: BodyInit, contentType: string, clientId = client.id, ipAddress?: string) {
  const request = new Request(`http://localhost:3000/api/leads/${clientId}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-forwarded-for": ipAddress ?? `203.0.113.${++ip}`,
      "x-forwarded-host": "app.example.com",
      "x-forwarded-proto": "https",
    },
    body,
  });
  return POST(request, { params: Promise.resolve({ clientId }) });
}

const postJson = (body: unknown, clientId?: string, ipAddress?: string) =>
  post(JSON.stringify(body), "application/json", clientId, ipAddress);

describe("POST /api/leads/[clientId]", () => {
  beforeEach(() => {
    vi.stubEnv("PUBLIC_BASE_URL", "");
    handleLead.mockResolvedValue({ text: "sent" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("accepts JSON and hands the lead over with the status callback URL", async () => {
    const response = await postJson({ name: "Jane", phone: "912-555-1234", message: "Leak" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(handleLead).toHaveBeenCalledWith(
      {
        client,
        name: "Jane",
        phone: "+19125551234",
        message: "Leak",
        smsStatusCallbackUrl: "https://app.example.com/api/twilio/sms/status",
      },
      {},
    );
  });

  it("accepts a plain HTML form post", async () => {
    const response = await post(
      new URLSearchParams({ name: "Jane", phone: "9125551234" }),
      "application/x-www-form-urlencoded",
    );
    expect(response.status).toBe(200);
    expect(handleLead).toHaveBeenCalledWith(expect.objectContaining({ phone: "+19125551234", message: null }), {});
  });

  it("answers ok when the text was suppressed, so opt-outs can't be probed", async () => {
    handleLead.mockResolvedValue({ text: "suppressed", reason: "opted_out" });
    const response = await postJson({ phone: "9125551234" });
    expect(await response.json()).toEqual({ ok: true });
  });

  it("honeypot: answers ok and does nothing", async () => {
    const response = await postJson({ phone: "9125551234", website: "spam" });
    expect(response.status).toBe(200);
    expect(handleLead).not.toHaveBeenCalled();
  });

  it("bad phone: 400 with a message the form can show", async () => {
    const response = await postJson({ phone: "123" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "Enter a valid US or Canadian mobile number." });
  });

  it("unreadable body: 400", async () => {
    expect((await post("{not json", "application/json")).status).toBe(400);
  });

  it("unknown or malformed client id: 404", async () => {
    expect((await postJson({ phone: "9125551234" }, "22222222-2222-4222-8222-222222222222")).status).toBe(404);
    expect((await postJson({ phone: "9125551234" }, "not-a-uuid")).status).toBe(404);
    expect(handleLead).not.toHaveBeenCalled();
  });

  it("rate limits one IP to 5 posts per 10 minutes", async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await postJson({ phone: "9125551234" }, client.id, "198.51.100.7")).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it("handler crash: 500, logged", async () => {
    handleLead.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await postJson({ phone: "9125551234" });
    expect(response.status).toBe(500);
  });

  it("OPTIONS: CORS preflight", () => {
    const response = OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
  });
});
