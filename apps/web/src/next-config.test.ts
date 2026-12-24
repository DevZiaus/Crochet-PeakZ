import type { NextConfig } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";

type RemotePatterns = NonNullable<
  NonNullable<NextConfig["images"]>["remotePatterns"]
>;

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.resetModules();
});

/**
 * Loads the Next config with the current process environment and returns its
 * `next/image` remote patterns.
 */
async function loadRemotePatterns(): Promise<RemotePatterns> {
  vi.resetModules();
  const config = await import("../next.config");
  return config.default.images?.remotePatterns ?? [];
}

describe("next.config image remote patterns", () => {
  it("allows any r2.dev bucket host by default", async () => {
    delete process.env["R2_PUBLIC_BASE_URL"];

    await expect(loadRemotePatterns()).resolves.toEqual([
      { protocol: "https", hostname: "**.r2.dev" },
    ]);
  });

  it("adds a custom https domain from R2_PUBLIC_BASE_URL", async () => {
    process.env["R2_PUBLIC_BASE_URL"] = "https://cdn.crochet-peakz.example";

    await expect(loadRemotePatterns()).resolves.toEqual([
      { protocol: "https", hostname: "**.r2.dev" },
      { protocol: "https", hostname: "cdn.crochet-peakz.example" },
    ]);
  });

  it("keeps a custom port on the custom domain pattern", async () => {
    process.env["R2_PUBLIC_BASE_URL"] =
      "https://cdn.crochet-peakz.example:8443/media";

    await expect(loadRemotePatterns()).resolves.toEqual([
      { protocol: "https", hostname: "**.r2.dev" },
      {
        protocol: "https",
        hostname: "cdn.crochet-peakz.example",
        port: "8443",
      },
    ]);
  });

  it("trims whitespace around R2_PUBLIC_BASE_URL before reading the domain", async () => {
    process.env["R2_PUBLIC_BASE_URL"] = "  https://cdn.crochet-peakz.example  ";

    await expect(loadRemotePatterns()).resolves.toEqual([
      { protocol: "https", hostname: "**.r2.dev" },
      { protocol: "https", hostname: "cdn.crochet-peakz.example" },
    ]);
  });

  it.each(["https://pub-e29f1ee1.r2.dev", "https://r2.dev"])(
    "does not duplicate an r2.dev host already covered by the default pattern: %s",
    async (value) => {
      process.env["R2_PUBLIC_BASE_URL"] = value;

      await expect(loadRemotePatterns()).resolves.toEqual([
        { protocol: "https", hostname: "**.r2.dev" },
      ]);
    },
  );

  it.each(["http://cdn.crochet-peakz.example", "not-a-url", "", "   ", "..."])(
    "ignores a non https, blank, or malformed R2_PUBLIC_BASE_URL: %s",
    async (value) => {
      process.env["R2_PUBLIC_BASE_URL"] = value;

      await expect(loadRemotePatterns()).resolves.toEqual([
        { protocol: "https", hostname: "**.r2.dev" },
      ]);
    },
  );
});
