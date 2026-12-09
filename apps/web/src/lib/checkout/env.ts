import type { PaymentMode } from "@crochet-peakz/shared";
import { getWebAuthEnv } from "@/lib/auth/web-env";

const PLACEHOLDER_PATTERN =
  /change[-_ ]?me|placeholder|your[-_ ]?(secret|key|value)|^\.+$/i;

const STRIPE_PUBLISHABLE_KEY_PATTERN = /^pk_(?:test|live)_[A-Za-z0-9]+$/;

/**
 * Checks whether an environment variable holds a real non placeholder value.
 * Matches `web-env.ts` and `apps/api/src/config/env.ts` placeholder rules.
 */
export function isRealEnvValue(value: string | undefined): value is string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "..." || PLACEHOLDER_PATTERN.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Returns true when `STRIPE_TRANSPORT=fake` is active on the web server
 * (test only mode for Playwright end to end runs).
 */
export function isFakeStripeTransport(
  source: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return source["STRIPE_TRANSPORT"]?.trim().toLowerCase() === "fake";
}

/**
 * Reads `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` at runtime on the server.
 * Accepts only non placeholder Stripe publishable keys (`pk_test_...` or
 * `pk_live_...`), returning `null` for blank, placeholder, secret shaped, or
 * malformed values; never fails `next build`.
 */
export function readRuntimeStripePublishableKey(
  source: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = source["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"];
  if (!isRealEnvValue(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  return STRIPE_PUBLISHABLE_KEY_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Resolves the effective payment mode shown in the browser.
 * Downgrades `"stripe"` to `"disabled"` when the publishable key is missing or
 * invalid (AC-17).
 */
export function resolveWebPaymentMode(
  apiPaymentMode: PaymentMode,
  publishableKey: string | null,
): PaymentMode {
  if (apiPaymentMode === "stripe" && !publishableKey) {
    return "disabled";
  }
  return apiPaymentMode;
}

/**
 * Validates web Stripe configuration on Node server startup (called from
 * `src/instrumentation.ts`, never during `phase-production-build`).
 *
 * - Rejects `STRIPE_TRANSPORT=fake` whenever `WEB_APP_URL` uses `https://`.
 * - Requires a valid `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (`pk_test_...` or
 *   `pk_live_...`) when `NODE_ENV=production` and `STRIPE_TRANSPORT !== "fake"`.
 */
export function validateWebStripeEnvOnStartup(
  source: Readonly<Record<string, string | undefined>> = process.env,
  webAppUrlOverride?: string,
): void {
  const webAppUrl = webAppUrlOverride ?? getWebAuthEnv().webAppUrl;
  const fakeTransport = isFakeStripeTransport(source);

  if (fakeTransport) {
    if (webAppUrl.toLowerCase().startsWith("https://")) {
      throw new Error(
        "STRIPE_TRANSPORT=fake is a test-only override and cannot be enabled when WEB_APP_URL uses https://.",
      );
    }
    return;
  }

  if (source["NODE_ENV"] === "production") {
    const publishableKey = readRuntimeStripePublishableKey(source);
    if (!publishableKey) {
      throw new Error(
        "Invalid or missing environment variable: NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY. Set a Stripe publishable key starting with pk_test_ or pk_live_ in production.",
      );
    }
  }
}
