import { describe, expect, it } from "vitest";
import {
  FULFILLMENT_STAGES,
  ORDER_CANCEL_REASON_LABELS,
  ORDER_CANCEL_REASON_MESSAGES,
  ORDER_REFUND_BANNER_MESSAGES,
  ORDER_STATUS_LABELS,
  PAYMENT_GATEWAY_LABELS,
  PAYMENT_STATUS_LABELS,
  isFulfillmentStatus,
  normalizeOrderNumber,
  normalizedOrderNumberInputSchema,
  normalizedOrderNumberSchema,
  projectFulfillmentStepper,
  sanitizeTrackingUrl,
} from "./index.js";

describe("order shared labels and schemas", () => {
  it("exposes customer safe labels for every order status, gateway, payment status, and cancel reason", () => {
    expect(ORDER_STATUS_LABELS).toEqual({
      PENDING_PAYMENT: "Pending payment",
      CONFIRMED: "Confirmed",
      PROCESSING: "Processing",
      HANDCRAFTING: "Handcrafting",
      READY_TO_SHIP: "Ready to ship",
      SHIPPED: "Shipped",
      DELIVERED: "Delivered",
      CANCELLED: "Cancelled",
      REFUNDED: "Refunded",
    });
    expect(PAYMENT_GATEWAY_LABELS).toEqual({
      STRIPE: "Card (Stripe)",
      PAYPAL: "PayPal",
      SSLCOMMERZ: "SSLCommerz",
      CASH_ON_DELIVERY: "Cash on Delivery",
    });
    expect(PAYMENT_STATUS_LABELS).toEqual({
      PAID: "Paid",
      UNPAID: "Pending payment",
      FAILED: "Payment failed",
      REFUNDED: "Refunded",
    });
    expect(ORDER_CANCEL_REASON_MESSAGES).toEqual({
      EXPIRED: "payment window expired",
      PAYMENT_FAILED: "payment did not go through",
      PAYMENT_MISMATCH: "payment verification failed",
      REPLACED: "replaced by a newer checkout attempt",
    });
    expect(ORDER_CANCEL_REASON_LABELS).toBe(ORDER_CANCEL_REASON_MESSAGES);
    expect(ORDER_REFUND_BANNER_MESSAGES.PENDING).toBe(
      "Your refund is in progress.",
    );
    expect(ORDER_REFUND_BANNER_MESSAGES.SUCCEEDED).toBe(
      "Your refund has been issued.",
    );
    expect(ORDER_REFUND_BANNER_MESSAGES.FAILED).toContain(
      "Contact support with your order number",
    );
  });

  it("normalizes order numbers by trimming and uppercasing", () => {
    expect(normalizeOrderNumber("  cp-261227-0001  ")).toBe("CP-261227-0001");
    expect(normalizeOrderNumber("Cp-261227-00012")).toBe("CP-261227-00012");
  });

  it("validates and normalizes order numbers with shared schemas", () => {
    expect(normalizedOrderNumberSchema.parse(" cp-261227-0001 ")).toBe(
      "CP-261227-0001",
    );
    expect(normalizedOrderNumberSchema.parse("CP-261227-00012")).toBe(
      "CP-261227-00012",
    );
    for (const invalid of [
      "",
      "CP-2612-0001",
      "CP-261227-001",
      "CP-261227-0001-EXTRA",
      "cp_261227_0001",
    ]) {
      expect(normalizedOrderNumberSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
    expect(
      normalizedOrderNumberInputSchema.parse({
        orderNumber: "  cp-261227-0001 ",
      }),
    ).toEqual({ orderNumber: "CP-261227-0001" });
    expect(
      normalizedOrderNumberInputSchema.safeParse({ orderNumber: "nope" })
        .success,
    ).toBe(false);
  });
});

describe("shared fulfillment rules", () => {
  it("keeps only trimmed https tracking urls without credentials", () => {
    expect(sanitizeTrackingUrl("  https://carrier.example/t/1  ")).toBe(
      "https://carrier.example/t/1",
    );
    for (const unsafe of [
      null,
      undefined,
      "",
      "   ",
      "http://carrier.example/t/1",
      "javascript:alert(1)",
      "https://user:pass@carrier.example/t/1",
      "https://user@carrier.example/t/1",
      "https://",
      "not a url",
    ]) {
      expect(sanitizeTrackingUrl(unsafe)).toBeNull();
    }
  });

  it("projects the six stage stepper with the caller's timestamp type", () => {
    const stringSteps = projectFulfillmentStepper({
      orderStatus: "SHIPPED",
      events: [
        { status: "CONFIRMED", createdAt: "2026-12-01T10:00:00.000Z" },
        { status: "CONFIRMED", createdAt: "2026-12-01T09:00:00.000Z" },
        { status: "SHIPPED", createdAt: "2026-12-04T10:00:00.000Z" },
      ],
    });
    expect(stringSteps.map((step) => step.status)).toEqual([
      ...FULFILLMENT_STAGES,
    ]);
    expect(stringSteps.map((step) => step.state)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
      "current",
      "upcoming",
    ]);
    expect(stringSteps[0]?.recordedAt).toBe("2026-12-01T09:00:00.000Z");
    expect(stringSteps[4]?.recordedAt).toBe("2026-12-04T10:00:00.000Z");
    expect(stringSteps[1]?.recordedAt).toBeNull();

    const dateSteps = projectFulfillmentStepper({
      orderStatus: "CANCELLED",
      events: [
        {
          status: "CONFIRMED",
          createdAt: new Date("2026-12-01T10:00:00.000Z"),
        },
        { status: "CONFIRMED", createdAt: new Date("invalid") },
      ],
    });
    expect(dateSteps.every((step) => step.state === "upcoming")).toBe(true);
    expect(dateSteps[0]?.recordedAt).toEqual(
      new Date("2026-12-01T10:00:00.000Z"),
    );
    expect(isFulfillmentStatus("CONFIRMED")).toBe(true);
    expect(isFulfillmentStatus("CANCELLED")).toBe(false);
  });
});
