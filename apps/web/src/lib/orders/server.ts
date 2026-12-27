import "server-only";
import { cookies, headers } from "next/headers";
import type {
  OrderDetailDto,
  OrderDetailResponse,
  OrderListResponse,
  OrderSummaryDto,
} from "@crochet-peakz/shared";
import { PROXY_CLIENT_IP_HEADER, readClientIp } from "@/lib/auth/client-ip";
import { getWebAuthEnv } from "@/lib/auth/web-env";

const ORDERS_SERVER_TIMEOUT_MS = 15_000;

async function fetchJson(path: string): Promise<Response | null> {
  const env = getWebAuthEnv();
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();
  if (!cookieHeader) {
    return null;
  }

  const clientIp = readClientIp(await headers());

  try {
    return await fetch(`${env.apiInternalUrl}${path}`, {
      headers: {
        cookie: cookieHeader,
        "x-proxy-secret": env.proxySharedSecret,
        "x-forwarded-for": clientIp,
        [PROXY_CLIENT_IP_HEADER]: clientIp,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(ORDERS_SERVER_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

/**
 * Loads one order's tracking detail on the server. Returns `"not_found"` on
 * 404 or 400 so the page can show the clean not found state.
 */
export async function fetchInitialOrderDetail(
  orderNumber: string,
): Promise<OrderDetailDto | "not_found" | null> {
  const response = await fetchJson(
    `/orders/${encodeURIComponent(orderNumber)}`,
  );
  if (!response) {
    return null;
  }

  if (response.status === 404 || response.status === 400) {
    return "not_found";
  }

  if (!response.ok) {
    return null;
  }

  try {
    const body = (await response.json()) as OrderDetailResponse;
    return body.data;
  } catch {
    return null;
  }
}

/**
 * Loads the signed in customer's latest orders on the server. Returns null when
 * the request fails so the track order page can show its retry state.
 */
export async function fetchInitialRecentOrders(): Promise<
  OrderSummaryDto[] | null
> {
  const response = await fetchJson("/orders");
  if (!response || !response.ok) {
    return null;
  }

  try {
    const body = (await response.json()) as OrderListResponse;
    return body.orders;
  } catch {
    return null;
  }
}
