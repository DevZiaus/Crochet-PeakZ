import { describe, expect, it } from "vitest";
import {
  formatOrderDate,
  formatOrderDeliveryWindow,
  getCancelledCopy,
  getOrderStatusAnnouncement,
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
