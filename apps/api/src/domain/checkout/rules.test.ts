import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
  calculateCheckoutDomainTotals,
  canCancelPendingOrder,
  canConfirmPendingOrder,
  canTransitionRefundStatus,
  canonicalizeCheckoutFingerprint,
  classifyPaymentSuccess,
  computeCheckoutFingerprint,
  computeDeferredProcessingExpiry,
  computeOrderExpiry,
  computeSortedStockDeltas,
  formatOrderNumber,
  getDhakaDateParts,
  isAutomaticLateSuccessRefundMetadata,
  isMatchingFullOrderRefund,
  mapGatewayRefundStatus,
  paymentMethodTypesForCurrency,
  resolveCancelReasonForStripeCanceled,
  selectShippingZone,
  sha256Hex,
  shouldApplyPaymentFailureEvent,
  sortVariantQuantities,
} from "./index.js";

describe("checkout domain rules", () => {
  it("computes SHA-256 hex identically to node:crypto", () => {
    const samples = [
      "",
      "abc",
      "The quick brown fox jumps over the lazy dog",
      "৳170 Crochet PeakZ ঢাকা 🧶",
      "a".repeat(200),
    ];
    for (const sample of samples) {
      const expected = createHash("sha256")
        .update(sample, "utf8")
        .digest("hex");
      expect(sha256Hex(sample)).toBe(expected);
    }
  });

  it("calculates checkout totals in integer minor units without floating point drift", () => {
    const totals = calculateCheckoutDomainTotals(
      [
        {
          status: "OK",
          unitPriceBdt: 1200.1,
          unitPriceUsd: 19.99,
          quantity: 2,
        },
        {
          status: "LOWERED",
          unitPriceBdt: 499.9,
          unitPriceUsd: 5.02,
          quantity: 1,
        },
        {
          status: "OUT_OF_STOCK",
          unitPriceBdt: 999,
          unitPriceUsd: 99,
          quantity: 1,
        },
        {
          status: "UNAVAILABLE",
          unitPriceBdt: null,
          unitPriceUsd: null,
          quantity: 3,
        },
      ],
      20,
      "USD",
    );

    expect(totals).toEqual({
      subtotal: 45,
      subtotalMinor: 4500,
      shipping: 20,
      shippingMinor: 2000,
      total: 65,
      totalMinor: 6500,
    });

    expect(
      calculateCheckoutDomainTotals(
        [{ status: "OK", unitPriceBdt: 1500, unitPriceUsd: 15, quantity: 1 }],
        null,
        "BDT",
      ),
    ).toEqual({
      subtotal: 1500,
      subtotalMinor: 150000,
      shipping: null,
      shippingMinor: null,
      total: null,
      totalMinor: null,
    });
  });

  it("selects exact shipping zone before wildcard and breaks ties by createdAt ASC then id ASC", () => {
    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");
    const zones = [
      {
        id: "zone-b",
        name: "International Newer",
        countries: ["*"],
        baseRateBdt: 3000,
        baseRateUsd: 25,
        isActive: true,
        createdAt: t2,
      },
      {
        id: "zone-z",
        name: "International Z",
        countries: ["*"],
        baseRateBdt: 2600,
        baseRateUsd: 22,
        isActive: true,
        createdAt: t1,
      },
      {
        id: "zone-a",
        name: "International",
        countries: ["*"],
        baseRateBdt: 2500,
        baseRateUsd: 20,
        isActive: true,
        createdAt: t1,
      },
      {
        id: "zone-inactive",
        name: "Inactive BD",
        countries: ["BD"],
        baseRateBdt: 10,
        baseRateUsd: 1,
        isActive: false,
        createdAt: new Date("2025-01-01T00:00:00Z"),
      },
      {
        id: "zone-bd",
        name: "Domestic BD",
        countries: ["BD"],
        baseRateBdt: 170,
        baseRateUsd: 2,
        isActive: true,
        createdAt: t2,
      },
    ];

    expect(selectShippingZone(zones, "bd", "BDT")).toEqual({
      id: "zone-bd",
      name: "Domestic BD",
      amount: 170,
      amountMinor: 17000,
    });
    expect(selectShippingZone(zones, "CA", "USD")).toEqual({
      id: "zone-a",
      name: "International",
      amount: 20,
      amountMinor: 2000,
    });
    const inactiveZone = zones[3];
    expect(inactiveZone).toBeDefined();
    expect(
      selectShippingZone(inactiveZone ? [inactiveZone] : [], "BD", "BDT"),
    ).toBeNull();
  });

  it("formats order numbers in Asia/Dhaka day and grows past 4 digits above 9999", () => {
    // 2026-12-01T18:30:00Z is 2026-12-02 00:30 in Asia/Dhaka (UTC+6).
    const utcEvening = new Date("2026-12-01T18:30:00Z");
    expect(getDhakaDateParts(utcEvening)).toEqual({
      year: "2026",
      month: "12",
      day: "02",
      isoDate: "2026-12-02",
      yyMmDd: "261202",
    });
    expect(formatOrderNumber(utcEvening, 1)).toBe("CP-261202-0001");
    expect(formatOrderNumber(utcEvening, 10000)).toBe("CP-261202-10000");
    expect(() => formatOrderNumber(utcEvening, 0)).toThrow(RangeError);
  });

  it("produces canonical order fingerprints insensitive to line order, case, whitespace, and phone formatting", () => {
    const a = computeCheckoutFingerprint({
      currency: "BDT",
      lines: [
        { variantId: "var-b", quantity: 1, unitPriceMinor: 50000 },
        { variantId: "var-a", quantity: 2, unitPriceMinor: 120000 },
      ],
      shippingMinor: 17000,
      address: {
        fullName: "  Nadia Rahman ",
        phone: "+880 (1711) 000-000",
        streetAddress: "House 12, Road 4",
        city: "Dhaka",
        stateDivision: "  ",
        postalCode: null,
        countryCode: "bd",
      },
    });

    const b = computeCheckoutFingerprint({
      currency: "BDT",
      lines: [
        { variantId: "var-a", quantity: 2, unitPriceMinor: 120000 },
        { variantId: "var-b", quantity: 1, unitPriceMinor: 50000 },
      ],
      shippingMinor: 17000,
      address: {
        fullName: "nadia rahman",
        phone: "+8801711000000",
        streetAddress: "  HOUSE 12, ROAD 4  ",
        city: "dhaka",
        stateDivision: null,
        postalCode: "",
        countryCode: "BD",
      },
    });

    expect(a).toBe(b);
    expect(a).toHaveLength(64);
    expect(
      createHash("sha256")
        .update(
          canonicalizeCheckoutFingerprint({
            currency: "BDT",
            lines: [
              { variantId: "var-a", quantity: 2, unitPriceMinor: 120000 },
              { variantId: "var-b", quantity: 1, unitPriceMinor: 50000 },
            ],
            shippingMinor: 17000,
            address: {
              fullName: "nadia rahman",
              phone: "+8801711000000",
              streetAddress: "house 12, road 4",
              city: "dhaka",
              stateDivision: null,
              postalCode: null,
              countryCode: "BD",
            },
          }),
        )
        .digest("hex"),
    ).toBe(a);
  });

  it("enforces payment method types, expiry, deferral caps, transition guards, and sorted stock deltas", () => {
    expect(paymentMethodTypesForCurrency("USD")).toEqual(["card", "link"]);
    expect(paymentMethodTypesForCurrency("BDT")).toEqual(["card"]);

    const now = new Date("2026-12-01T10:00:00Z");
    expect(computeOrderExpiry(now).toISOString()).toBe(
      "2026-12-01T10:30:00.000Z",
    );

    const createdAt = new Date("2026-12-01T00:00:00Z");
    expect(computeDeferredProcessingExpiry(now, createdAt)?.toISOString()).toBe(
      "2026-12-01T10:05:00.000Z",
    );
    const nearCap = new Date("2026-12-01T23:58:00Z");
    expect(
      computeDeferredProcessingExpiry(nearCap, createdAt)?.toISOString(),
    ).toBe("2026-12-02T00:00:00.000Z");
    const atCap = new Date("2026-12-02T00:00:00Z");
    expect(computeDeferredProcessingExpiry(atCap, createdAt)).toBeNull();
    const pastCap = new Date("2026-12-02T00:05:00Z");
    expect(computeDeferredProcessingExpiry(pastCap, createdAt)).toBeNull();

    expect(
      resolveCancelReasonForStripeCanceled(
        new Date("2026-12-01T09:59:00Z"),
        now,
      ),
    ).toBe("EXPIRED");
    expect(
      resolveCancelReasonForStripeCanceled(
        new Date("2026-12-01T10:15:00Z"),
        now,
      ),
    ).toBe("PAYMENT_FAILED");

    expect(canConfirmPendingOrder("PENDING_PAYMENT", "UNPAID")).toBe(true);
    expect(canConfirmPendingOrder("CANCELLED", "UNPAID")).toBe(false);
    expect(canCancelPendingOrder("PENDING_PAYMENT")).toBe(true);
    expect(canCancelPendingOrder("CONFIRMED")).toBe(false);

    expect(classifyPaymentSuccess("PENDING_PAYMENT", "UNPAID", null)).toBe(
      "CONFIRM_PENDING",
    );
    expect(classifyPaymentSuccess("CANCELLED", "UNPAID", "EXPIRED")).toBe(
      "RE_RESERVE_AND_CONFIRM",
    );
    expect(
      classifyPaymentSuccess("CANCELLED", "UNPAID", "PAYMENT_FAILED"),
    ).toBe("RE_RESERVE_AND_CONFIRM");
    expect(classifyPaymentSuccess("CANCELLED", "UNPAID", "REPLACED")).toBe(
      "REFUND_REPLACED",
    );
    expect(classifyPaymentSuccess("CANCELLED", "UNPAID", "EXPIRED", true)).toBe(
      "RESUME_REFUND",
    );
    expect(
      classifyPaymentSuccess("CANCELLED", "UNPAID", "PAYMENT_FAILED", true),
    ).toBe("RESUME_REFUND");
    expect(
      classifyPaymentSuccess("CANCELLED", "UNPAID", "REPLACED", true),
    ).toBe("RESUME_REFUND");
    expect(classifyPaymentSuccess("CANCELLED", "REFUNDED", "EXPIRED")).toBe(
      "NOOP",
    );
    expect(
      classifyPaymentSuccess("CANCELLED", "FAILED", "PAYMENT_MISMATCH"),
    ).toBe("NOOP");
    expect(
      classifyPaymentSuccess("CANCELLED", "UNPAID", "PAYMENT_MISMATCH"),
    ).toBe("NOOP");
    expect(classifyPaymentSuccess("CONFIRMED", "PAID", null)).toBe("NOOP");

    expect(mapGatewayRefundStatus("succeeded")).toBe("SUCCEEDED");
    expect(mapGatewayRefundStatus("pending")).toBe("PENDING");
    expect(mapGatewayRefundStatus("requires_action")).toBe("PENDING");
    expect(mapGatewayRefundStatus("failed")).toBe("FAILED");
    expect(mapGatewayRefundStatus("canceled")).toBe("CANCELED");

    expect(canTransitionRefundStatus(null, "PENDING")).toBe(true);
    expect(canTransitionRefundStatus("PENDING", "SUCCEEDED")).toBe(true);
    expect(canTransitionRefundStatus("PENDING", "FAILED")).toBe(true);
    expect(canTransitionRefundStatus("SUCCEEDED", "PENDING")).toBe(false);
    expect(canTransitionRefundStatus("FAILED", "PENDING")).toBe(false);
    expect(canTransitionRefundStatus("FAILED", "SUCCEEDED")).toBe(false);
    expect(canTransitionRefundStatus("SUCCEEDED", "FAILED")).toBe(true);
    expect(canTransitionRefundStatus("SUCCEEDED", "CANCELED")).toBe(true);

    expect(
      isMatchingFullOrderRefund({
        refundPaymentIntentId: "pi_1",
        expectedProviderReference: "pi_1",
        refundAmountMinor: 167000,
        expectedAmountMinor: 167000,
        refundCurrency: "BDT",
        expectedCurrency: "BDT",
      }),
    ).toBe(true);
    expect(
      isMatchingFullOrderRefund({
        refundPaymentIntentId: "pi_1",
        expectedProviderReference: "pi_1",
        refundAmountMinor: 50000,
        expectedAmountMinor: 167000,
        refundCurrency: "BDT",
        expectedCurrency: "BDT",
      }),
    ).toBe(false);
    expect(
      isMatchingFullOrderRefund({
        refundPaymentIntentId: "pi_1",
        expectedProviderReference: "pi_1",
        refundAmountMinor: null,
        expectedAmountMinor: 167000,
        refundCurrency: "BDT",
        expectedCurrency: "BDT",
      }),
    ).toBe(false);
    expect(
      isMatchingFullOrderRefund({
        refundPaymentIntentId: "pi_1",
        expectedProviderReference: "pi_1",
        refundAmountMinor: 167000,
        expectedAmountMinor: 167000,
        refundCurrency: "USD",
        expectedCurrency: "BDT",
      }),
    ).toBe(false);
    expect(
      isMatchingFullOrderRefund({
        refundPaymentIntentId: "pi_other",
        expectedProviderReference: "pi_1",
        refundAmountMinor: 167000,
        expectedAmountMinor: 167000,
        refundCurrency: "BDT",
        expectedCurrency: "BDT",
      }),
    ).toBe(false);

    expect(
      isAutomaticLateSuccessRefundMetadata(
        {
          checkoutRefundSource: CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
          orderId: "ord-1",
        },
        "ord-1",
      ),
    ).toBe(true);
    expect(
      isAutomaticLateSuccessRefundMetadata(
        {
          checkoutRefundSource: CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
          orderId: "ord-other",
        },
        "ord-1",
      ),
    ).toBe(false);
    expect(isAutomaticLateSuccessRefundMetadata({}, "ord-1")).toBe(false);

    // Older than the clock drift tolerance stays ignored
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T09:59:00Z"),
        new Date("2026-12-01T10:01:00Z"),
      ),
    ).toBe(false);
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T10:01:00Z"),
        new Date("2026-12-01T10:01:00Z"),
      ),
    ).toBe(true);
    // Same second whole-second Stripe event vs millisecond retry timestamp
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T10:01:00.000Z"),
        new Date("2026-12-01T10:01:00.750Z"),
      ),
    ).toBe(true);
    // Older second event stays ignored even when retry had milliseconds
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T09:59:59.000Z"),
        new Date("2026-12-01T10:01:00.750Z"),
      ),
    ).toBe(false);
    // Server clock ahead of Stripe: a fresh decline up to the tolerance before the
    // retry stamp is still applied
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T10:00:30Z"),
        new Date("2026-12-01T10:01:00Z"),
      ),
    ).toBe(true);
    // Exactly at the tolerance boundary is accepted
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T10:00:00Z"),
        new Date("2026-12-01T10:01:00Z"),
      ),
    ).toBe(true);
    // One second past the tolerance is rejected
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T09:59:59Z"),
        new Date("2026-12-01T10:01:00Z"),
      ),
    ).toBe(false);
    // Callers can override the tolerance
    expect(
      shouldApplyPaymentFailureEvent(
        new Date("2026-12-01T10:00:30Z"),
        new Date("2026-12-01T10:01:00Z"),
        0,
      ),
    ).toBe(false);

    expect(
      sortVariantQuantities([
        { variantId: "v-c", quantity: 1 },
        { variantId: "v-a", quantity: 2 },
        { variantId: "v-c", quantity: 1 },
      ]),
    ).toEqual([
      { variantId: "v-a", quantity: 2 },
      { variantId: "v-c", quantity: 2 },
    ]);

    expect(
      computeSortedStockDeltas(
        [
          { variantId: "v-a", quantity: 1 },
          { variantId: "v-b", quantity: 2 },
        ],
        [
          { variantId: "v-a", quantity: 1 },
          { variantId: "v-b", quantity: 1 },
          { variantId: "v-c", quantity: 3 },
        ],
      ),
    ).toEqual([
      { variantId: "v-b", delta: -1 },
      { variantId: "v-c", delta: 3 },
    ]);
  });
});
