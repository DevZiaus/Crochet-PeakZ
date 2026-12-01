import "server-only";
import { cookies, headers } from "next/headers";
import type {
  CheckoutOrderStatusDto,
  CheckoutOrderStatusResponse,
  CheckoutPayloadDto,
  CheckoutResponse,
  CurrencyCode,
} from "@crochet-peakz/shared";
import { PROXY_CLIENT_IP_HEADER, readClientIp } from "@/lib/auth/client-ip";
import { getWebAuthEnv } from "@/lib/auth/web-env";

const CHECKOUT_SERVER_TIMEOUT_MS = 15_000;

/**
 * Loads the initial checkout context and server quote on the server for
 * `CheckoutPage`. Forwards the incoming cookies (including any rotated cookie
 * from `src/proxy.ts`), proxy secret, and resolved client IP.
 */
export async function fetchInitialCheckout(
  currency: CurrencyCode,
): Promise<CheckoutPayloadDto | null> {
  const env = getWebAuthEnv();
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();
  if (!cookieHeader) {
    return null;
  }

  const clientIp = readClientIp(await headers());

  try {
    const response = await fetch(
      `${env.apiInternalUrl}/checkout?currency=${encodeURIComponent(currency)}`,
      {
        headers: {
          cookie: cookieHeader,
          "x-proxy-secret": env.proxySharedSecret,
          "x-forwarded-for": clientIp,
          [PROXY_CLIENT_IP_HEADER]: clientIp,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(CHECKOUT_SERVER_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as CheckoutResponse;
    return body.data;
  } catch {
    return null;
  }
}

/**
 * Loads the initial order status snapshot on the server for
 * `/checkout/complete`. Returns `"not_found"` on 404 or 400 so the page
 * triggers Next.js `notFound()`.
 */
export async function fetchInitialOrderStatus(
  orderNumber: string,
): Promise<CheckoutOrderStatusDto | "not_found" | null> {
  const env = getWebAuthEnv();
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();
  if (!cookieHeader) {
    return null;
  }

  const clientIp = readClientIp(await headers());

  try {
    const response = await fetch(
      `${env.apiInternalUrl}/checkout/orders/${encodeURIComponent(orderNumber)}`,
      {
        headers: {
          cookie: cookieHeader,
          "x-proxy-secret": env.proxySharedSecret,
          "x-forwarded-for": clientIp,
          [PROXY_CLIENT_IP_HEADER]: clientIp,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(CHECKOUT_SERVER_TIMEOUT_MS),
      },
    );

    if (response.status === 404 || response.status === 400) {
      return "not_found";
    }

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as CheckoutOrderStatusResponse;
    return body.data;
  } catch {
    return null;
  }
}
