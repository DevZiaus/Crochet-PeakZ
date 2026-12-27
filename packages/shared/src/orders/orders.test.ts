import { describe, expect, it } from "vitest";
import {
  ORDER_CANCEL_REASON_LABELS,
  ORDER_CANCEL_REASON_MESSAGES,
  ORDER_REFUND_BANNER_MESSAGES,
  ORDER_STATUS_LABELS,
  PAYMENT_GATEWAY_LABELS,
  PAYMENT_STATUS_LABELS,
  normalizeOrderNumber,
  normalizedOrderNumberInputSchema,
  normalizedOrderNumberSchema,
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
