import type { NextRequest } from "next/server";
import { CHECKOUT_MAX_BODY_BYTES } from "@crochet-peakz/shared";
import { proxyApiRequest, type ApiProxyConfig } from "@/lib/api-proxy";
import { isFakeStripeTransport } from "@/lib/checkout/env";

/** Forces request time evaluation on every call. */
export const dynamic = "force-dynamic";

const CHECKOUT_TIMEOUT_MS = 15_000;
const ORDER_STATUS_PATH_PATTERN = /^orders\/CP-\d{6}-\d{4,}$/;

function isAllowedCheckoutPath(method: string, targetPath: string): boolean {
  if (method === "GET") {
    return targetPath === "" || ORDER_STATUS_PATH_PATTERN.test(targetPath);
  }
  if (method === "POST") {
    return targetPath === "orders";
  }
  return false;
}

const CHECKOUT_PROXY_CONFIG: ApiProxyConfig = {
  upstreamBasePath: "/checkout",
  allowedMethods: ["GET", "POST"],
  isAllowedPath: isAllowedCheckoutPath,
  maxBodyBytes: CHECKOUT_MAX_BODY_BYTES,
  notFoundMessage: "Unknown checkout endpoint.",
  unavailableMessage: "The checkout service did not answer. Try again.",
  shouldRefreshOn401: () => true,
  timeoutMs: CHECKOUT_TIMEOUT_MS,
};

const TEST_EVENTS_PROXY_CONFIG: ApiProxyConfig = {
  upstreamBasePath: "/test-support/stripe",
  allowedMethods: ["POST"],
  isAllowedPath: (method, targetPath) =>
    method === "POST" && targetPath === "events",
  maxBodyBytes: CHECKOUT_MAX_BODY_BYTES,
  notFoundMessage: "Unknown checkout endpoint.",
  unavailableMessage: "The checkout service did not answer. Try again.",
  shouldRefreshOn401: () => true,
  timeoutMs: CHECKOUT_TIMEOUT_MS,
};

interface CheckoutRouteContext {
  params: Promise<{ path?: string[] }>;
}

/**
 * Forwards `GET /api/checkout` and `GET /api/checkout/orders/:orderNumber`.
 */
export async function GET(
  request: NextRequest,
  context: CheckoutRouteContext,
): Promise<Response> {
  const { path = [] } = await context.params;
  return proxyApiRequest(request, path, CHECKOUT_PROXY_CONFIG);
}

/**
 * Forwards `POST /api/checkout/orders` and, ONLY when `STRIPE_TRANSPORT=fake`,
 * `POST /api/checkout/test-events` -> `/api/test-support/stripe/events`.
 */
export async function POST(
  request: NextRequest,
  context: CheckoutRouteContext,
): Promise<Response> {
  const { path = [] } = await context.params;
  if (
    path.length === 1 &&
    path[0] === "test-events" &&
    isFakeStripeTransport()
  ) {
    return proxyApiRequest(request, ["events"], TEST_EVENTS_PROXY_CONFIG);
  }
  return proxyApiRequest(request, path, CHECKOUT_PROXY_CONFIG);
}
