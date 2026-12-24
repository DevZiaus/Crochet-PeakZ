import path from "node:path";
import type { NextConfig } from "next";

/**
 * Remote image patterns allowed by `next/image`.
 *
 * R2 development buckets on `*.r2.dev` are always allowed. When
 * `R2_PUBLIC_BASE_URL` names a custom domain, that hostname is added at build
 * time so the optimizer can fetch product images from it. Rebuild the web app
 * when the public base URL changes.
 */
function r2RemotePatterns(): NonNullable<
  NonNullable<NextConfig["images"]>["remotePatterns"]
> {
  const patterns: NonNullable<
    NonNullable<NextConfig["images"]>["remotePatterns"]
  > = [{ protocol: "https", hostname: "**.r2.dev" }];

  const raw = process.env.R2_PUBLIC_BASE_URL?.trim();
  if (!raw) {
    return patterns;
  }

  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.hostname === "r2.dev" ||
      url.hostname.endsWith(".r2.dev")
    ) {
      return patterns;
    }
    patterns.push({
      protocol: "https",
      hostname: url.hostname,
      ...(url.port ? { port: url.port } : {}),
    });
  } catch {
    // Ignore malformed values here; the API validates R2_PUBLIC_BASE_URL at startup.
  }

  return patterns;
}

const nextConfig: NextConfig = {
  experimental: {
    // Applies the security-relevant upgrade guidance for this app.
    agentUpgrade: "security",
  },
  // Emit a self-contained server bundle so the app can run on any Node.js
  // host or container, not only on Vercel.
  output: "standalone",
  // The workspace root contains the lockfile and shared package, so trace
  // files from the repository root rather than apps/web.
  outputFileTracingRoot: path.join(__dirname, "../../"),
  poweredByHeader: false,
  transpilePackages: ["@crochet-peakz/shared"],
  images: {
    remotePatterns: r2RemotePatterns(),
  },
};

export default nextConfig;
