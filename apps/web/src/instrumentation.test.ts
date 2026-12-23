import { afterEach, describe, expect, it, vi } from "vitest";

const originalEnv = { ...process.env };

afterEach(() => {
  vi.resetModules();
  process.env = { ...originalEnv };
});

describe("register", () => {
  it("validates the auth env when the node server starts", async () => {
    process.env = { ...originalEnv, NEXT_RUNTIME: "nodejs" };
    delete process.env["NEXT_PHASE"];
    delete process.env["PROXY_SHARED_SECRET"];

    const { register } = await import("./instrumentation");

    await expect(register()).rejects.toThrow("Missing PROXY_SHARED_SECRET");
  });

  it("stays quiet during the build phase", async () => {
    process.env = {
      ...originalEnv,
      NEXT_RUNTIME: "nodejs",
      NEXT_PHASE: "phase-production-build",
    };
    delete process.env["PROXY_SHARED_SECRET"];

    const { register } = await import("./instrumentation");

    await expect(register()).resolves.toBeUndefined();
  });

  it("stays quiet outside the node runtime", async () => {
    process.env = { ...originalEnv, NEXT_RUNTIME: "edge" };
    delete process.env["NEXT_PHASE"];
    delete process.env["PROXY_SHARED_SECRET"];

    const { register } = await import("./instrumentation");

    await expect(register()).resolves.toBeUndefined();
  });

  it("rejects an invalid TRUSTED_PROXY_HOPS when starting the node runtime", async () => {
    process.env = {
      ...originalEnv,
      NEXT_RUNTIME: "nodejs",
      API_INTERNAL_URL: "http://api.test/api",
      PROXY_SHARED_SECRET: "test-secret-0123456789",
      WEB_APP_URL: "https://shop.example.com",
      TRUSTED_PROXY_HOPS: "0",
    };
    delete process.env["NEXT_PHASE"];

    const { register } = await import("./instrumentation");

    await expect(register()).rejects.toThrow(/Invalid TRUSTED_PROXY_HOPS/);
  });

  it("rejects missing or placeholder NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY in production on node startup (spec 0009 AC-17)", async () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      NEXT_RUNTIME: "nodejs",
      API_INTERNAL_URL: "http://api.test/api",
      PROXY_SHARED_SECRET: "test-secret-0123456789",
      WEB_APP_URL: "https://shop.example.com",
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "...",
    };
    delete process.env["NEXT_PHASE"];
    delete process.env["STRIPE_TRANSPORT"];

    const { register } = await import("./instrumentation");

    await expect(register()).rejects.toThrow(
      /NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY/,
    );
  });

  it("rejects a secret shaped NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY in production without leaking the value", async () => {
    // Built at runtime so the literal never trips secret scanning.
    const secretShapedKey = ["sk", "live", "51DoNotExposeSecretKey123"].join(
      "_",
    );
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      NEXT_RUNTIME: "nodejs",
      API_INTERNAL_URL: "http://api.test/api",
      PROXY_SHARED_SECRET: "test-secret-0123456789",
      WEB_APP_URL: "https://shop.example.com",
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: secretShapedKey,
    };
    delete process.env["NEXT_PHASE"];
    delete process.env["STRIPE_TRANSPORT"];

    const { register } = await import("./instrumentation");

    let caught: Error | null = null;
    try {
      await register();
    } catch (error) {
      caught = error as Error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toMatch(/NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY/);
    expect(caught?.message).not.toContain(secretShapedKey);
  });

  it("rejects STRIPE_TRANSPORT=fake when WEB_APP_URL uses https:// on node startup (spec 0009 AC-17)", async () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "development",
      NEXT_RUNTIME: "nodejs",
      API_INTERNAL_URL: "http://api.test/api",
      PROXY_SHARED_SECRET: "test-secret-0123456789",
      WEB_APP_URL: "https://shop.example.com",
      STRIPE_TRANSPORT: "fake",
    };
    delete process.env["NEXT_PHASE"];

    const { register } = await import("./instrumentation");

    await expect(register()).rejects.toThrow(/STRIPE_TRANSPORT=fake/);
  });
});
