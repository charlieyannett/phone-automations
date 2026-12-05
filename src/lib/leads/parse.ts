import { z } from "zod";

import { isTextablePhone, normalizePhone } from "@/lib/phone";

/** Hidden form field real visitors never fill in. Anything in it means a bot. */
export const HONEYPOT_FIELD = "website";

const leadSchema = z.object({
  name: z.string().trim().max(100, "Name is too long.").optional(),
  phone: z.string({ error: "Phone number is required." }).trim().min(1, "Phone number is required.").max(40),
  message: z.string().trim().max(2000, "Message is too long.").optional(),
  [HONEYPOT_FIELD]: z.string().optional(),
});

export type ParsedLead =
  | { ok: true; spam: true }
  | { ok: true; spam: false; name: string | null; phone: string; message: string | null }
  | { ok: false; error: string };

/** Read a JSON or form-encoded body. Unknown fields are ignored. */
export async function readLeadBody(request: Request): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const json: unknown = await request.json();
      return json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
    }
    const form = await request.formData();
    const fields: Record<string, unknown> = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") fields[key] = value;
    }
    return fields;
  } catch {
    return null;
  }
}

export function parseLead(fields: Record<string, unknown>): ParsedLead {
  const parsed = leadSchema.safeParse(fields);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid form data." };
  }

  const data = parsed.data;
  if (data[HONEYPOT_FIELD]?.trim()) {
    return { ok: true, spam: true };
  }

  const phone = normalizePhone(data.phone);
  if (!phone || !isTextablePhone(phone)) {
    return { ok: false, error: "Enter a valid US or Canadian mobile number." };
  }

  return { ok: true, spam: false, name: data.name || null, phone, message: data.message || null };
}
