import { describe, expect, it } from "vitest";
import {
  getContactEmailStartupWarning,
  getTrustedProxyHops,
  loadEnv,
  resolveApiPaymentMode,
} from "./env.js";

/** Minimal environment that satisfies every required value. */
const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgresql://user:password@localhost:5432/crochet_peakz",
  NODE_ENV: "test",
  JWT_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  PROXY_SHARED_SECRET: "proxy-secret-0123456789",
  WEB_APP_URL: "http://localhost:3000",
  GOOGLE_CLIENT_ID: "google-client-id",
  GOOGLE_CLIENT_SECRET: "google-client-secret",
  FACEBOOK_APP_ID: "facebook-app-id",
  FACEBOOK_APP_SECRET: "facebook-app-secret",
  RESEND_API_KEY: "re_test_key",
  EMAIL_FROM: "Crochet PeakZ <hello@example.com>",
  R2_PUBLIC_BASE_URL: "https://pub-test.r2.dev",
};

describe("loadEnv startup validation", () => {
  it("accepts a complete environment", () => {
    expect(() => loadEnv(baseEnv)).not.toThrow();
  });

  it("reads and normalizes R2_PUBLIC_BASE_URL", () => {
    expect(loadEnv(baseEnv).r2PublicBaseUrl).toBe("https://pub-test.r2.dev");
    expect(
      loadEnv({
        ...baseEnv,
        R2_PUBLIC_BASE_URL: "https://cdn.example.com/media///",
      }).r2PublicBaseUrl,
    ).toBe("https://cdn.example.com/media");
    expect(
      loadEnv({
        ...baseEnv,
        R2_PUBLIC_BASE_URL: "https://cdn.example.com/",
      }).r2PublicBaseUrl,
    ).toBe("https://cdn.example.com");
    expect(
      loadEnv({
        ...baseEnv,
        R2_PUBLIC_BASE_URL: "  https://cdn.example.com/media  ",
      }).r2PublicBaseUrl,
    ).toBe("https://cdn.example.com/media");
  });

  it.each([
    "not-a-url",
    "http://pub-test.r2.dev",
    "ftp://pub-test.r2.dev",
    "https://user:pass@pub-test.r2.dev",
    "https://pub-test.r2.dev?token=abc",
    "https://pub-test.r2.dev#frag",
    "placeholder",
    "...",
  ])("refuses an invalid R2_PUBLIC_BASE_URL %s", (value) => {
    expect(() => loadEnv({ ...baseEnv, R2_PUBLIC_BASE_URL: value })).toThrow(
      /R2_PUBLIC_BASE_URL/,
    );
  });

  it("refuses a blank R2_PUBLIC_BASE_URL", () => {
    for (const value of ["", "   "]) {
      expect(() => loadEnv({ ...baseEnv, R2_PUBLIC_BASE_URL: value })).toThrow(
        /Missing required environment variable: R2_PUBLIC_BASE_URL/,
      );
    }
  });

  it.each([
    "DATABASE_URL",
    "JWT_SECRET",
    "JWT_REFRESH_SECRET",
    "PROXY_SHARED_SECRET",
    "WEB_APP_URL",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "FACEBOOK_APP_ID",
    "FACEBOOK_APP_SECRET",
    "RESEND_API_KEY",
    "EMAIL_FROM",
    "R2_PUBLIC_BASE_URL",
  ])("refuses to start when %s is missing and names it (AC-15)", (name) => {
    const source = Object.fromEntries(
      Object.entries(baseEnv).filter(([key]) => key !== name),
    );

    expect(() => loadEnv(source)).toThrow(new RegExp(name));
  });

  it("refuses a placeholder JWT secret (AC-15)", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        JWT_SECRET: "change-me-change-me-change-me-change",
      }),
    ).toThrow(/JWT_SECRET is still set to a placeholder/);
  });

  it("refuses a JWT secret shorter than 32 characters (AC-15)", () => {
    expect(() => loadEnv({ ...baseEnv, JWT_SECRET: "too-short" })).toThrow(
      /JWT_SECRET must be at least 32 characters/,
    );
  });

  it("refuses the same value for both JWT secrets (AC-15)", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        JWT_SECRET: "c".repeat(32),
        JWT_REFRESH_SECRET: "c".repeat(32),
      }),
    ).toThrow(/must be different values/);
  });

  it("refuses a malformed WEB_APP_URL (AC-15)", () => {
    expect(() =>
      loadEnv({ ...baseEnv, WEB_APP_URL: "not-an-absolute-url" }),
    ).toThrow(/Invalid WEB_APP_URL/);
  });

  it("refuses a WEB_APP_URL that is not http or https (AC-15)", () => {
    expect(() =>
      loadEnv({ ...baseEnv, WEB_APP_URL: "ftp://shop.example.com" }),
    ).toThrow(/WEB_APP_URL must use http or https/);
  });

  it("refuses an EMAIL_FROM without an address (AC-15)", () => {
    expect(() => loadEnv({ ...baseEnv, EMAIL_FROM: "Crochet PeakZ" })).toThrow(
      /EMAIL_FROM/,
    );
  });

  it.each(["foo@", "@example.com", "foo@bar", "Crochet PeakZ <hello>"])(
    "refuses a malformed EMAIL_FROM address %s (AC-15)",
    (value) => {
      expect(() => loadEnv({ ...baseEnv, EMAIL_FROM: value })).toThrow(
        /EMAIL_FROM/,
      );
    },
  );

  it("accepts a display name with a real address (AC-15)", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        EMAIL_FROM: "Crochet PeakZ <hello@example.com>",
      }),
    ).not.toThrow();
  });

  it("accepts a localhost sender outside production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        EMAIL_FROM: "Crochet PeakZ <hello@localhost>",
      }),
    ).not.toThrow();
  });

  it("refuses a localhost sender in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        EMAIL_FROM: "hello@localhost",
      }),
    ).toThrow(/EMAIL_FROM/);
  });

  it("defaults CONTACT_EMAIL to hello@crochetpeakz.tech when unset", () => {
    const env = loadEnv(baseEnv);
    expect(env.contactEmail).toBe("hello@crochetpeakz.tech");
  });

  it("accepts a valid CONTACT_EMAIL override", () => {
    const env = loadEnv({
      ...baseEnv,
      CONTACT_EMAIL: "support@crochetpeakz.tech",
    });
    expect(env.contactEmail).toBe("support@crochetpeakz.tech");
  });

  it("rejects an invalid or placeholder CONTACT_EMAIL", () => {
    expect(() =>
      loadEnv({ ...baseEnv, CONTACT_EMAIL: "not-an-email" }),
    ).toThrow(/CONTACT_EMAIL/);
    expect(() =>
      loadEnv({ ...baseEnv, CONTACT_EMAIL: "change-me@example.com" }),
    ).toThrow(/CONTACT_EMAIL/);
  });
});

describe("loadEnv OAuth endpoint overrides", () => {
  it("leaves the provider endpoints at their defaults when unset", () => {
    const env = loadEnv(baseEnv);

    expect(env.googleClient.endpoints).toBeUndefined();
    expect(env.facebookClient.endpoints).toBeUndefined();
  });

  it("reads local mock provider endpoints in a non-production environment", () => {
    const env = loadEnv({
      ...baseEnv,
      GOOGLE_AUTH_URL: "http://127.0.0.1:9099/oauth/google/authorize",
      GOOGLE_TOKEN_URL: "http://127.0.0.1:9099/oauth/google/token",
      GOOGLE_USERINFO_URL: "http://127.0.0.1:9099/oauth/google/userinfo",
      FACEBOOK_AUTH_URL: "http://127.0.0.1:9099/oauth/facebook/authorize",
      FACEBOOK_TOKEN_URL: "http://127.0.0.1:9099/oauth/facebook/token",
      FACEBOOK_PROFILE_URL: "http://127.0.0.1:9099/oauth/facebook/profile",
    });

    expect(env.googleClient.endpoints).toEqual({
      authorizationUrl: "http://127.0.0.1:9099/oauth/google/authorize",
      tokenUrl: "http://127.0.0.1:9099/oauth/google/token",
      profileUrl: "http://127.0.0.1:9099/oauth/google/userinfo",
    });
    expect(env.facebookClient.endpoints).toEqual({
      authorizationUrl: "http://127.0.0.1:9099/oauth/facebook/authorize",
      tokenUrl: "http://127.0.0.1:9099/oauth/facebook/token",
      profileUrl: "http://127.0.0.1:9099/oauth/facebook/profile",
    });
  });

  it("rejects an invalid override URL", () => {
    expect(() => loadEnv({ ...baseEnv, GOOGLE_AUTH_URL: "not-a-url" })).toThrow(
      /Invalid GOOGLE_AUTH_URL/,
    );
  });

  it("rejects endpoint overrides in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        GOOGLE_AUTH_URL: "http://127.0.0.1:9099/oauth/google/authorize",
      }),
    ).toThrow(/test-only overrides/);
  });
});

describe("getContactEmailStartupWarning", () => {
  it("warns when EMAIL_FROM uses resend.dev in display-name form with default CONTACT_EMAIL", () => {
    const env = loadEnv({
      ...baseEnv,
      EMAIL_FROM: "Crochet PeakZ <onboarding@resend.dev>",
    });

    const warning = getContactEmailStartupWarning(env);
    expect(warning).toContain("onboarding@resend.dev");
    expect(warning).toContain("hello@crochetpeakz.tech");
    expect(warning).toContain("CONTACT_EMAIL");
  });

  it("warns when EMAIL_FROM uses bare onboarding@resend.dev with default CONTACT_EMAIL", () => {
    const env = loadEnv({
      ...baseEnv,
      EMAIL_FROM: "onboarding@resend.dev",
    });

    expect(getContactEmailStartupWarning(env)).not.toBeNull();
  });

  it("warns when EMAIL_FROM uses resend.dev even when CONTACT_EMAIL is overridden", () => {
    const env = loadEnv({
      ...baseEnv,
      EMAIL_FROM: "Crochet PeakZ <onboarding@resend.dev>",
      CONTACT_EMAIL: "owner@example.com",
    });

    const warning = getContactEmailStartupWarning(env);
    expect(warning).toContain("onboarding@resend.dev");
    expect(warning).toContain("owner@example.com");
    expect(warning).toMatch(/verify a sending domain/i);
  });

  it("warns when EMAIL_FROM uses a resend.dev subdomain", () => {
    const env = loadEnv({
      ...baseEnv,
      EMAIL_FROM: "Crochet PeakZ <hello@mail.resend.dev>",
      CONTACT_EMAIL: "owner@example.com",
    });

    const warning = getContactEmailStartupWarning(env);
    expect(warning).toContain("hello@mail.resend.dev");
    expect(warning).toContain("owner@example.com");
  });

  it("returns null when EMAIL_FROM uses a custom domain", () => {
    const env = loadEnv({
      ...baseEnv,
      EMAIL_FROM: "Crochet PeakZ <no-reply@crochetpeakz.tech>",
    });

    expect(getContactEmailStartupWarning(env)).toBeNull();
  });
});

describe("getTrustedProxyHops", () => {
  it("maps numeric TRUST_PROXY values and defaults non-numeric settings to 1", () => {
    expect(getTrustedProxyHops(loadEnv(baseEnv).trustProxy)).toBe(1);
    expect(
      getTrustedProxyHops(loadEnv({ ...baseEnv, TRUST_PROXY: "0" }).trustProxy),
    ).toBe(1);
    expect(
      getTrustedProxyHops(
        loadEnv({ ...baseEnv, TRUST_PROXY: "true" }).trustProxy,
      ),
    ).toBe(1);
    expect(
      getTrustedProxyHops(
        loadEnv({ ...baseEnv, TRUST_PROXY: "loopback" }).trustProxy,
      ),
    ).toBe(1);
    expect(
      getTrustedProxyHops(loadEnv({ ...baseEnv, TRUST_PROXY: "1" }).trustProxy),
    ).toBe(1);
    expect(
      getTrustedProxyHops(loadEnv({ ...baseEnv, TRUST_PROXY: "2" }).trustProxy),
    ).toBe(2);
    expect(
      getTrustedProxyHops(loadEnv({ ...baseEnv, TRUST_PROXY: "3" }).trustProxy),
    ).toBe(3);
  });
});

describe("loadEnv CONTACT_EMAIL_TRANSPORT", () => {
  it("defaults to resend when unset", () => {
    expect(loadEnv(baseEnv).contactEmailTransport).toBe("resend");
  });

  it("accepts log outside production", () => {
    expect(
      loadEnv({
        ...baseEnv,
        NODE_ENV: "development",
        CONTACT_EMAIL_TRANSPORT: "log",
      }).contactEmailTransport,
    ).toBe("log");
    expect(
      loadEnv({
        ...baseEnv,
        NODE_ENV: "test",
        CONTACT_EMAIL_TRANSPORT: "log",
      }).contactEmailTransport,
    ).toBe("log");
  });

  it("rejects log in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        CONTACT_EMAIL_TRANSPORT: "log",
      }),
    ).toThrow(/test-only override/);
  });

  it("rejects unknown transport values", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        CONTACT_EMAIL_TRANSPORT: "smtp",
      }),
    ).toThrow(/Invalid CONTACT_EMAIL_TRANSPORT/);
  });
});

describe("loadEnv Stripe configuration", () => {
  it("treats blank or placeholder Stripe keys as disabled outside production", () => {
    const unsetEnv = loadEnv(baseEnv);
    expect(unsetEnv.stripe).toEqual({
      secretKey: null,
      webhookSecret: null,
      transport: "stripe",
    });
    expect(resolveApiPaymentMode(unsetEnv.stripe)).toBe("disabled");

    const placeholderEnv = loadEnv({
      ...baseEnv,
      STRIPE_SECRET_KEY: "...",
      STRIPE_WEBHOOK_SECRET: "change-me",
    });
    expect(placeholderEnv.stripe).toEqual({
      secretKey: null,
      webhookSecret: null,
      transport: "stripe",
    });
    expect(resolveApiPaymentMode(placeholderEnv.stripe)).toBe("disabled");
  });

  it("enables stripe mode when both keys are non placeholder values", () => {
    const env = loadEnv({
      ...baseEnv,
      STRIPE_SECRET_KEY: "sk_test_real_key_value",
      STRIPE_WEBHOOK_SECRET: "whsec_real_secret_value",
    });
    expect(env.stripe).toEqual({
      secretKey: "sk_test_real_key_value",
      webhookSecret: "whsec_real_secret_value",
      transport: "stripe",
    });
    expect(resolveApiPaymentMode(env.stripe)).toBe("stripe");
  });

  it("accepts STRIPE_TRANSPORT=fake outside production", () => {
    const env = loadEnv({
      ...baseEnv,
      STRIPE_TRANSPORT: "fake",
    });
    expect(env.stripe?.transport).toBe("fake");
    expect(resolveApiPaymentMode(env.stripe)).toBe("fake");
  });

  it("rejects STRIPE_TRANSPORT=fake in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        STRIPE_TRANSPORT: "fake",
        STRIPE_SECRET_KEY: "sk_live_real_key",
        STRIPE_WEBHOOK_SECRET: "whsec_live_secret",
      }),
    ).toThrow(/STRIPE_TRANSPORT=fake/);
  });

  it("requires real Stripe keys in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "...",
        STRIPE_WEBHOOK_SECRET: "whsec_live_secret",
      }),
    ).toThrow(/STRIPE_SECRET_KEY/);

    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "sk_live_real_key",
        STRIPE_WEBHOOK_SECRET: "",
      }),
    ).toThrow(/STRIPE_WEBHOOK_SECRET/);

    const prod = loadEnv({
      ...baseEnv,
      NODE_ENV: "production",
      STRIPE_SECRET_KEY: "sk_live_real_key",
      STRIPE_WEBHOOK_SECRET: "whsec_live_secret",
    });
    expect(resolveApiPaymentMode(prod.stripe)).toBe("stripe");
  });

  it("rejects malformed Stripe credentials in production", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "stripe-secret-typo",
        STRIPE_WEBHOOK_SECRET: "whsec_live_secret",
      }),
    ).toThrow(/Invalid environment variable: STRIPE_SECRET_KEY/);

    expect(() =>
      loadEnv({
        ...baseEnv,
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "sk_live_real_key",
        STRIPE_WEBHOOK_SECRET: "webhook-secret-typo",
      }),
    ).toThrow(/Invalid environment variable: STRIPE_WEBHOOK_SECRET/);
  });

  it("accepts restricted and test Stripe key prefixes in production", () => {
    const prod = loadEnv({
      ...baseEnv,
      NODE_ENV: "production",
      STRIPE_SECRET_KEY: "rk_live_restricted_key",
      STRIPE_WEBHOOK_SECRET: "whsec_live_secret",
    });
    expect(resolveApiPaymentMode(prod.stripe)).toBe("stripe");
  });

  it("rejects unknown STRIPE_TRANSPORT values", () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        STRIPE_TRANSPORT: "sandbox",
      }),
    ).toThrow(/Invalid STRIPE_TRANSPORT/);
  });
});
