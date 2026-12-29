import { describe, expect, it } from "vitest";
import {
  formatOrderDate,
  formatOrderDeliveryWindow,
  formatOrderLocalDate,
  formatOrderTimestamp,
  getCancelledCopy,
  getOrderStatusAnnouncement,
  getOrderStatusCopy,
  isFulfillmentStatus,
  isPendingRefundOrder,
  projectFulfillmentSteps,
  sanitizeTrackingUrlForDisplay,
  shouldAutoPollOrder,
  shouldKeepPollingOrder,
  shouldShowEstimatedDelivery,
  type OrderStatusSnapshot,
} from "./order-display";

function snapshot(
  overrides?: Partial<OrderStatusSnapshot>,
): OrderStatusSnapshot {
  return {
    orderNumber: "CP-261227-0001",
    orderStatus: "PENDING_PAYMENT",
    paymentStatus: "UNPAID",
    refundStatus: null,
    cancelReason: null,
    lastPaymentFailure: null,
    ...overrides,
  };
}

describe("order polling predicate", () => {
  it("polls only for pending payment without a failure or cancelled with a pending refund", () => {
    expect(shouldAutoPollOrder(snapshot())).toBe(true);
    expect(
      shouldAutoPollOrder(
        snapshot({ lastPaymentFailure: { message: "Card declined" } }),
      ),
    ).toBe(false);
    expect(
      shouldAutoPollOrder(
        snapshot({ orderStatus: "CANCELLED", refundStatus: "PENDING" }),
      ),
    ).toBe(true);
    for (const refundStatus of ["SUCCEEDED", "FAILED", "CANCELED"] as const) {
      expect(
        shouldAutoPollOrder(
          snapshot({ orderStatus: "CANCELLED", refundStatus }),
        ),
      ).toBe(false);
    }
    expect(
      shouldAutoPollOrder(
        snapshot({ orderStatus: "CANCELLED", refundStatus: null }),
      ),
    ).toBe(false);
    for (const orderStatus of [
      "CONFIRMED",
      "PROCESSING",
      "HANDCRAFTING",
      "READY_TO_SHIP",
      "SHIPPED",
      "DELIVERED",
      "REFUNDED",
    ] as const) {
      expect(
        shouldAutoPollOrder(snapshot({ orderStatus, refundStatus: "PENDING" })),
      ).toBe(false);
    }
  });

  it("stops checkout complete polling after the timeout", () => {
    expect(shouldKeepPollingOrder(snapshot(), false)).toBe(true);
    expect(shouldKeepPollingOrder(snapshot(), true)).toBe(false);
  });

  it("identifies cancelled orders with a pending late refund", () => {
    expect(
      isPendingRefundOrder(
        snapshot({ orderStatus: "CANCELLED", refundStatus: "PENDING" }),
      ),
    ).toBe(true);
    expect(
      isPendingRefundOrder(
        snapshot({ orderStatus: "CANCELLED", refundStatus: "FAILED" }),
      ),
    ).toBe(false);
  });
});

describe("order display formatting", () => {
  it("formats calendar dates in UTC and delivery windows", () => {
    expect(formatOrderDate("2026-12-09")).toBe("Dec 9, 2026");
    expect(formatOrderDeliveryWindow("2026-12-09", "2026-12-11")).toBe(
      "Dec 9, 2026 to Dec 11, 2026",
    );
    expect(formatOrderDeliveryWindow("2026-12-09", "2026-12-09")).toBe(
      "Dec 9, 2026",
    );
    expect(formatOrderDeliveryWindow("2026-12-09", null)).toBeNull();
    expect(formatOrderDeliveryWindow(null, "2026-12-11")).toBeNull();
    expect(formatOrderDate(null)).toBe("");
    expect(formatOrderDate("")).toBe("");
    expect(formatOrderDate("not-a-date")).toBe("");
  });

  it("formats order timestamps and dates in UTC so server and browser renders match (AC-6)", () => {
    const timestamp = "2026-12-01T22:05:00.000Z";
    expect(formatOrderTimestamp(timestamp)).toBe("Dec 1, 2026, 10:05 PM");
    expect(formatOrderLocalDate(timestamp)).toBe("Dec 1, 2026");
    expect(formatOrderTimestamp(null)).toBe("");
    expect(formatOrderTimestamp("not-a-date")).toBe("");
    expect(formatOrderLocalDate(null)).toBe("");
    expect(formatOrderLocalDate("not-a-date")).toBe("");
  });

  it("maps fulfillment statuses to visible copy and leaves non fulfillment statuses without copy (AC-2, AC-6)", () => {
    expect(getOrderStatusCopy("CONFIRMED")).toEqual({
      heading: "Payment received",
      description:
        "Thank you for your order. Your handmade pieces are confirmed.",
    });
    expect(getOrderStatusCopy("PROCESSING")?.heading).toBe(
      "Processing your order",
    );
    expect(getOrderStatusCopy("HANDCRAFTING")).toEqual({
      heading: "Handcrafting your order",
      description: "Your pieces are being made by hand.",
    });
    expect(getOrderStatusCopy("READY_TO_SHIP")?.heading).toBe("Ready to ship");
    expect(getOrderStatusCopy("SHIPPED")?.heading).toBe("Order shipped");
    expect(getOrderStatusCopy("DELIVERED")?.heading).toBe("Order delivered");
    for (const status of [
      "PENDING_PAYMENT",
      "CANCELLED",
      "REFUNDED",
    ] as const) {
      expect(getOrderStatusCopy(status)).toBeNull();
      expect(isFulfillmentStatus(status)).toBe(false);
    }
    for (const status of [
      "CONFIRMED",
      "PROCESSING",
      "HANDCRAFTING",
      "READY_TO_SHIP",
      "SHIPPED",
      "DELIVERED",
    ] as const) {
      expect(isFulfillmentStatus(status)).toBe(true);
    }
  });

  it("hides estimated delivery for digital and non fulfillable statuses", () => {
    const base = {
      estimatedDeliveryMin: "2026-12-09",
      estimatedDeliveryMax: "2026-12-11",
    };
    expect(
      shouldShowEstimatedDelivery({
        ...base,
        digitalOnly: false,
        orderStatus: "CONFIRMED",
      }),
    ).toBe(true);
    expect(
      shouldShowEstimatedDelivery({
        ...base,
        digitalOnly: true,
        orderStatus: "CONFIRMED",
      }),
    ).toBe(false);
    for (const orderStatus of [
      "PENDING_PAYMENT",
      "CANCELLED",
      "REFUNDED",
    ] as const) {
      expect(
        shouldShowEstimatedDelivery({
          ...base,
          digitalOnly: false,
          orderStatus,
        }),
      ).toBe(false);
    }
    expect(
      shouldShowEstimatedDelivery({
        digitalOnly: false,
        orderStatus: "CONFIRMED",
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
      }),
    ).toBe(false);
    expect(
      shouldShowEstimatedDelivery({
        digitalOnly: false,
        orderStatus: "CONFIRMED",
        estimatedDeliveryMin: "2026-12-09",
        estimatedDeliveryMax: null,
      }),
    ).toBe(false);
  });

  it("uses customer safe cancellation copy", () => {
    expect(
      getCancelledCopy({
        paymentStatus: "REFUNDED",
        refundStatus: "SUCCEEDED",
        cancelReason: null,
      }),
    ).toBe(
      "Your payment was refunded because an item sold out while you were paying.",
    );
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: "PENDING",
        cancelReason: null,
      }),
    ).toContain("We're processing your refund");
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: "FAILED",
        cancelReason: null,
      }),
    ).toContain("We could not complete your automatic refund");
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: null,
        cancelReason: "EXPIRED",
      }),
    ).toBe(
      "This order expired before payment finished. Your cart still has your items.",
    );
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: null,
        cancelReason: "PAYMENT_FAILED",
      }),
    ).toBe("Your payment was cancelled. Your cart still has your items.");
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: null,
        cancelReason: "PAYMENT_MISMATCH",
      }),
    ).toContain("could not be verified automatically");
    expect(
      getCancelledCopy(
        {
          paymentStatus: "UNPAID",
          refundStatus: "PENDING",
          cancelReason: null,
        },
        true,
      ),
    ).toBe(
      "Your refund is still processing. Check back shortly or contact support with your order number.",
    );
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: "CANCELED",
        cancelReason: null,
      }),
    ).toBe(
      "We could not complete your automatic refund. Please contact support with your order number.",
    );
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: null,
        cancelReason: "REPLACED",
      }),
    ).toBe("This order was replaced by a newer checkout.");
    expect(
      getCancelledCopy({
        paymentStatus: "UNPAID",
        refundStatus: null,
        cancelReason: null,
      }),
    ).toBe("This order was cancelled. Your cart still has your items.");
  });

  it("builds polite status announcements", () => {
    expect(
      getOrderStatusAnnouncement(snapshot({ orderStatus: "SHIPPED" }), false),
    ).toBe("Order CP-261227-0001 has shipped.");
    expect(
      getOrderStatusAnnouncement(
        snapshot({
          orderStatus: "PENDING_PAYMENT",
          lastPaymentFailure: { message: "Card declined" },
        }),
        false,
      ),
    ).toBe("Your payment didn't go through: Card declined");
    expect(
      getOrderStatusAnnouncement(snapshot({ orderStatus: "REFUNDED" }), false),
    ).toContain("has been refunded");
    expect(
      getOrderStatusAnnouncement(snapshot({ orderStatus: "CONFIRMED" }), false),
    ).toBe("Payment received for order CP-261227-0001.");
    expect(
      getOrderStatusAnnouncement(
        snapshot({ orderStatus: "PROCESSING" }),
        false,
      ),
    ).toBe("Order CP-261227-0001 is being processed.");
    expect(
      getOrderStatusAnnouncement(
        snapshot({ orderStatus: "HANDCRAFTING" }),
        false,
      ),
    ).toBe("Order CP-261227-0001 is being handcrafted.");
    expect(
      getOrderStatusAnnouncement(
        snapshot({ orderStatus: "READY_TO_SHIP" }),
        false,
      ),
    ).toBe("Order CP-261227-0001 is ready to ship.");
    expect(
      getOrderStatusAnnouncement(snapshot({ orderStatus: "DELIVERED" }), false),
    ).toBe("Order CP-261227-0001 has been delivered.");
    expect(
      getOrderStatusAnnouncement(
        snapshot({ orderStatus: "PENDING_PAYMENT" }),
        false,
      ),
    ).toBe(
      "We're still confirming your payment. This page will update, or check back in a minute.",
    );
    expect(
      getOrderStatusAnnouncement(
        snapshot({ orderStatus: "PENDING_PAYMENT" }),
        true,
      ),
    ).toBe(
      "Still waiting on payment confirmation. Check back shortly or contact support with your order number.",
    );
    expect(
      getOrderStatusAnnouncement(
        snapshot({
          orderStatus: "CANCELLED",
          cancelReason: "EXPIRED",
          refundStatus: null,
        }),
        false,
      ),
    ).toBe(
      "This order expired before payment finished. Your cart still has your items.",
    );
  });
});

describe("order stepper and tracking link safety", () => {
  it("marks skipped earlier stages completed and sets the current stage", () => {
    const steps = projectFulfillmentSteps("SHIPPED", [
      { status: "CONFIRMED", createdAt: "2026-12-01T10:00:00.000Z" },
      { status: "CONFIRMED", createdAt: "2026-12-01T09:00:00.000Z" },
      { status: "SHIPPED", createdAt: "2026-12-04T10:00:00.000Z" },
    ]);
    expect(steps.map((step) => step.status)).toEqual([
      "CONFIRMED",
      "PROCESSING",
      "HANDCRAFTING",
      "READY_TO_SHIP",
      "SHIPPED",
      "DELIVERED",
    ]);
    expect(steps.map((step) => step.state)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
      "current",
      "upcoming",
    ]);
    expect(steps[0]?.recordedAt).toBe("2026-12-01T09:00:00.000Z");
    expect(steps[1]?.recordedAt).toBeNull();
    expect(steps[4]?.recordedAt).toBe("2026-12-04T10:00:00.000Z");
  });

  it("marks the first stage current for a confirmed order and keeps non fulfillment orders upcoming (AC-6)", () => {
    const confirmed = projectFulfillmentSteps("CONFIRMED", []);
    expect(confirmed.map((step) => step.state)).toEqual([
      "current",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(confirmed.every((step) => step.recordedAt === null)).toBe(true);
    const cancelled = projectFulfillmentSteps("CANCELLED", [
      { status: "PENDING_PAYMENT", createdAt: "2026-12-01T10:00:00.000Z" },
      { status: "CONFIRMED", createdAt: "2026-12-01T10:05:00.000Z" },
    ]);
    expect(cancelled.map((step) => step.state)).toEqual([
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(cancelled[0]?.recordedAt).toBe("2026-12-01T10:05:00.000Z");
  });

  it("sanitizes tracking urls for display", () => {
    expect(sanitizeTrackingUrlForDisplay(" https://carrier.example/t ")).toBe(
      "https://carrier.example/t",
    );
    for (const unsafe of [
      null,
      "",
      "http://carrier.example/t",
      "javascript:alert(1)",
      "https://user:pass@carrier.example/t",
      "not-a-url",
    ]) {
      expect(sanitizeTrackingUrlForDisplay(unsafe)).toBeNull();
    }
  });
});
