import type { NextRequest } from "next/server";
import { CHECKOUT_MAX_BODY_BYTES } from "@crochet-peakz/shared";
import { proxyApiRequest, type ApiProxyConfig } from "@/lib/api-proxy";

/** Forces request time evaluation on every call. */
export const dynamic = "force-dynamic";

const ORDERS_TIMEOUT_MS = 15_000;
const ORDER_SEGMENT_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

function isAllowedOrdersPath(method: string, targetPath: string): boolean {
  return (
    method === "GET" &&
    (targetPath === "" || ORDER_SEGMENT_PATTERN.test(targetPath))
  );
}

const ORDERS_PROXY_CONFIG: ApiProxyConfig = {
  upstreamBasePath: "/orders",
  allowedMethods: ["GET"],
  isAllowedPath: isAllowedOrdersPath,
  maxBodyBytes: CHECKOUT_MAX_BODY_BYTES,
  notFoundMessage: "Unknown orders endpoint.",
  unavailableMessage: "The orders service did not answer. Try again.",
  shouldRefreshOn401: () => true,
  timeoutMs: ORDERS_TIMEOUT_MS,
};

interface OrdersRouteContext {
  params: Promise<{ path?: string[] }>;
}

/**
 * Forwards `GET /api/orders` and `GET /api/orders/:orderNumber`.
 */
export async function GET(
  request: NextRequest,
  context: OrdersRouteContext,
): Promise<Response> {
  const { path = [] } = await context.params;
  return proxyApiRequest(request, path, ORDERS_PROXY_CONFIG);
}
