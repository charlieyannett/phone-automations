import { describe, expect, it } from "vitest";

import { shouldUpdateDeliveryStatus } from "@/lib/sms/delivery-status";

describe("shouldUpdateDeliveryStatus", () => {
  it("moves forward", () => {
    expect(shouldUpdateDeliveryStatus("queued", "sent")).toBe(true);
    expect(shouldUpdateDeliveryStatus("sent", "delivered")).toBe(true);
    expect(shouldUpdateDeliveryStatus("sent", "undelivered")).toBe(true);
  });

  it("ignores late, out-of-order callbacks", () => {
    expect(shouldUpdateDeliveryStatus("delivered", "sent")).toBe(false);
    expect(shouldUpdateDeliveryStatus("delivered", "undelivered")).toBe(false);
  });

  it("ignores unknown incoming statuses and accepts any known one over an unknown current", () => {
    expect(shouldUpdateDeliveryStatus("sent", "mystery")).toBe(false);
    expect(shouldUpdateDeliveryStatus(null, "sent")).toBe(true);
  });
});
