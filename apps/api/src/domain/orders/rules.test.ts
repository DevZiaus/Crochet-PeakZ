import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DELIVERY_POLICY,
  FULFILLMENT_STAGES,
  computeEstimatedDeliveryWindow,
  parseDeliveryPolicy,
  projectFulfillmentStepper,
  sanitizeTrackingUrl,
} from "./rules.js";

const VALID_POLICY = {
  processingDays: 2,
  domesticDeliveryDays: "3-5",
  internationalDeliveryDays: "10-14",
};

describe("order delivery window rules", () => {
  it("computes calendar day delivery dates in Asia/Dhaka excluding the paid date", () => {
    // 2026-12-01 20:00 UTC is already 2026-12-02 02:00 in Asia/Dhaka.
    const window = computeEstimatedDeliveryWindow({
      paidAt: new Date("2026-12-01T20:00:00.000Z"),
      digitalOnly: false,
      shippingAddress: { countryCode: "BD" },
      items: [{ product: { leadTimeDays: 4 } }],
      shippingPolicy: VALID_POLICY,
    });

    // paidDateDhaka = 2026-12-02; prep = max(2, 4) = 4; domestic 3-5.
    expect(window?.estimatedDeliveryMin.toISOString().slice(0, 10)).toBe(
      "2026-12-09",
    );
    expect(window?.estimatedDeliveryMax.toISOString().slice(0, 10)).toBe(
      "2026-12-11",
    );
  });

  it("uses international transit for non Bangladesh orders and ignores lower lead times", () => {
    const window = computeEstimatedDeliveryWindow({
      paidAt: new Date("2026-12-01T10:00:00.000Z"),
      digitalOnly: false,
      shippingAddress: { countryCode: "CA" },
      items: [{ product: { leadTimeDays: 1 } }],
      shippingPolicy: VALID_POLICY,
    });

    // paidDate = 2026-12-01; prep = 2; international 10-14.
    expect(window?.estimatedDeliveryMin.toISOString().slice(0, 10)).toBe(
      "2026-12-13",
    );
    expect(window?.estimatedDeliveryMax.toISOString().slice(0, 10)).toBe(
      "2026-12-17",
    );
  });

  it("returns null for digital only orders and falls back safely on invalid policy", () => {
    expect(
      computeEstimatedDeliveryWindow({
        paidAt: new Date("2026-12-01T10:00:00.000Z"),
        digitalOnly: true,
        items: [],
        shippingPolicy: VALID_POLICY,
      }),
    ).toBeNull();

    const onFallback = vi.fn();
    const window = computeEstimatedDeliveryWindow({
      paidAt: new Date("2026-12-01T10:00:00.000Z"),
      digitalOnly: false,
      shippingAddress: { countryCode: "BD" },
      items: [],
      shippingPolicy: { processingDays: 99 },
      onPolicyFallback: onFallback,
    });
    expect(onFallback).toHaveBeenCalledTimes(1);
    // Default: processing 3, domestic 5-7.
    expect(window?.estimatedDeliveryMin.toISOString().slice(0, 10)).toBe(
      "2026-12-09",
    );
    expect(window?.estimatedDeliveryMax.toISOString().slice(0, 10)).toBe(
      "2026-12-11",
    );
  });
});

describe("delivery policy parsing", () => {
  it("accepts valid policies and single value transit ranges", () => {
    expect(parseDeliveryPolicy(VALID_POLICY)).toEqual({
      processingDays: 2,
      domesticDeliveryDays: { minDays: 3, maxDays: 5 },
      internationalDeliveryDays: { minDays: 10, maxDays: 14 },
    });
    expect(
      parseDeliveryPolicy({
        processingDays: 0,
        domesticDeliveryDays: " 4 ",
        internationalDeliveryDays: "0-180",
      }),
    ).toEqual({
      processingDays: 0,
      domesticDeliveryDays: { minDays: 4, maxDays: 4 },
      internationalDeliveryDays: { minDays: 0, maxDays: 180 },
    });
  });

  it("falls back with the callback for missing or malformed values", () => {
    const invalidValues: unknown[] = [
      null,
      undefined,
      [],
      "3-5",
      {
        processingDays: -1,
        domesticDeliveryDays: "3-5",
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 61,
        domesticDeliveryDays: "3-5",
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 1.5,
        domesticDeliveryDays: "3-5",
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 2,
        domesticDeliveryDays: "5-3",
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 2,
        domesticDeliveryDays: "3-5-7",
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 2,
        domesticDeliveryDays: "3-5",
        internationalDeliveryDays: "10-181",
      },
      {
        processingDays: 2,
        domesticDeliveryDays: 3,
        internationalDeliveryDays: "10-14",
      },
      {
        processingDays: 2,
        domesticDeliveryDays: "3-5",
        internationalDeliveryDays: "a-b",
      },
    ];
    for (const value of invalidValues) {
      const onFallback = vi.fn();
      expect(parseDeliveryPolicy(value, onFallback)).toEqual(
        DEFAULT_DELIVERY_POLICY,
      );
      expect(onFallback).toHaveBeenCalledTimes(1);
    }
  });
});

describe("sanitizeTrackingUrl", () => {
  it("keeps trimmed https urls with hostnames and no credentials", () => {
    expect(
      sanitizeTrackingUrl("  https://carrier.example/track/123?x=1  "),
    ).toBe("https://carrier.example/track/123?x=1");
  });

  it("rejects non https, credentials, missing hosts, and malformed urls", () => {
    for (const unsafe of [
      null,
      undefined,
      "",
      "   ",
      "http://carrier.example/track/123",
      "javascript:alert(1)",
      "https://user:pass@carrier.example/track",
      "https://user@carrier.example/track",
      "https://",
      "not a url",
    ]) {
      expect(sanitizeTrackingUrl(unsafe)).toBeNull();
    }
  });
});

describe("fulfillment stepper projection", () => {
  it("marks earlier stages completed even when skipped and uses the earliest event timestamp", () => {
    const steps = projectFulfillmentStepper({
      orderStatus: "SHIPPED",
      events: [
        { status: "CONFIRMED", createdAt: new Date("2026-12-01T10:00:00Z") },
        { status: "CONFIRMED", createdAt: new Date("2026-12-01T09:00:00Z") },
        { status: "SHIPPED", createdAt: new Date("2026-12-04T10:00:00Z") },
      ],
    });

    expect(steps.map((step) => step.status)).toEqual([...FULFILLMENT_STAGES]);
    expect(steps.map((step) => step.state)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
      "current",
      "upcoming",
    ]);
    expect(steps[0]?.recordedAt?.toISOString()).toBe(
      "2026-12-01T09:00:00.000Z",
    );
    expect(steps[1]?.recordedAt).toBeNull();
    expect(steps[2]?.recordedAt).toBeNull();
    expect(steps[3]?.recordedAt).toBeNull();
    expect(steps[4]?.recordedAt?.toISOString()).toBe(
      "2026-12-04T10:00:00.000Z",
    );
    expect(steps[5]?.recordedAt).toBeNull();
  });

  it("marks every stage upcoming for non fulfillment statuses", () => {
    const steps = projectFulfillmentStepper({
      orderStatus: "CANCELLED",
      events: [{ status: "CONFIRMED", createdAt: "2026-12-01T10:00:00.000Z" }],
    });
    expect(steps.every((step) => step.state === "upcoming")).toBe(true);
    expect(steps[0]?.recordedAt?.toISOString()).toBe(
      "2026-12-01T10:00:00.000Z",
    );
  });
});
