import { describe, expect, it } from "vitest";
import {
  isFakeStripeTransport,
  readRuntimeStripePublishableKey,
  resolveWebPaymentMode,
  validateWebStripeEnvOnStartup,
} from "./env";

describe("web Stripe runtime env helpers (AC-17)", () => {
  it("treats blank and placeholder publishable keys as null", () => {
    expect(readRuntimeStripePublishableKey({})).toBeNull();
    expect(
      readRuntimeStripePublishableKey({
        NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "...",
      }),
    ).toBeNull();
    expect(
      readRuntimeStripePublishableKey({
        NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "change-me",
      }),
    ).toBeNull();
    expect(
      readRuntimeStripePublishableKey({
        NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_test_12345",
      }),
    ).toBe("pk_test_12345");
    expect(
      readRuntimeStripePublishableKey({
        NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_live_12345",
      }),
    ).toBe("pk_live_12345");
  });

  it("rejects secret shaped and malformed publishable keys before rendering or starting in production", () => {
    const rejectedValues = [
      "sk_live_51SecretKeyValue12345",
      "sk_test_51SecretKeyValue12345",
      "rk_live_51RestrictedKey12345",
      "whsec_1234567890abcdef",
      "pk_test_",
      "pk_live_",
      "pk_test_...",
      "pk_test_placeholder",
      "pk_test_change_me",
      "pk_test_123 456",
      "not-a-stripe-key",
    ];

    for (const badKey of rejectedValues) {
      expect(
        readRuntimeStripePublishableKey({
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: badKey,
        }),
      ).toBeNull();

      let caught: Error | null = null;
      try {
        validateWebStripeEnvOnStartup(
          {
            NODE_ENV: "production",
            NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: badKey,
          },
          "https://crochetpeakz.tech",
        );
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toMatch(/NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY/);
      if (badKey !== "pk_test_" && badKey !== "pk_live_") {
        expect(caught?.message).not.toContain(badKey);
      }
    }
  });

  it("downgrades stripe mode to disabled when the publishable key is missing", () => {
    expect(resolveWebPaymentMode("stripe", null)).toBe("disabled");
    expect(resolveWebPaymentMode("stripe", "pk_test_12345")).toBe("stripe");
    expect(resolveWebPaymentMode("fake", null)).toBe("fake");
    expect(resolveWebPaymentMode("disabled", "pk_test_12345")).toBe("disabled");
  });

  it("validates startup config for production and fake transport safety", () => {
    expect(isFakeStripeTransport({ STRIPE_TRANSPORT: "fake" })).toBe(true);
    expect(isFakeStripeTransport({})).toBe(false);

    // Development without publishable key succeeds
    expect(() => {
      validateWebStripeEnvOnStartup(
        { NODE_ENV: "development" },
        "http://localhost:3000",
      );
    }).not.toThrow();

    // Production without publishable key fails loudly
    expect(() => {
      validateWebStripeEnvOnStartup(
        { NODE_ENV: "production" },
        "https://crochetpeakz.tech",
      );
    }).toThrow(/NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY/);

    // Production with real publishable key succeeds
    expect(() => {
      validateWebStripeEnvOnStartup(
        {
          NODE_ENV: "production",
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_live_12345",
        },
        "https://crochetpeakz.tech",
      );
    }).not.toThrow();

    // Local Playwright next start with STRIPE_TRANSPORT=fake on http://localhost succeeds
    expect(() => {
      validateWebStripeEnvOnStartup(
        { NODE_ENV: "production", STRIPE_TRANSPORT: "fake" },
        "http://localhost:3000",
      );
    }).not.toThrow();

    // STRIPE_TRANSPORT=fake on an https:// origin is rejected
    expect(() => {
      validateWebStripeEnvOnStartup(
        { NODE_ENV: "production", STRIPE_TRANSPORT: "fake" },
        "https://crochetpeakz.tech",
      );
    }).toThrow(/STRIPE_TRANSPORT=fake/);
  });
});
