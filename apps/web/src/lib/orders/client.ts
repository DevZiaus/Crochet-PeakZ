import type {
  OrderDetailDto,
  OrderDetailResponse,
  OrderListResponse,
  OrderSummaryDto,
} from "@crochet-peakz/shared";

interface ApiErrorPayload {
  error?: {
    message?: string;
    statusCode?: number;
    code?: string;
    details?: Record<string, unknown>;
  };
}

/** Typed browser error thrown by orders proxy calls. */
export class OrdersApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    message: string,
    options?: {
      code?: string;
      details?: Record<string, unknown>;
      retryAfterSeconds?: number;
    },
  ) {
    super(message);
    this.name = "OrdersApiError";
    this.status = status;
    this.code = options?.code;
    this.details = options?.details;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

async function parseError(response: Response): Promise<OrdersApiError> {
  const retryHeader = response.headers.get("retry-after");
  const parsedRetry = retryHeader
    ? Number.parseInt(retryHeader, 10)
    : Number.NaN;
  const retryAfterSeconds =
    Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined;

  let payload: ApiErrorPayload | null = null;
  try {
    payload = (await response.json()) as ApiErrorPayload;
  } catch {
    payload = null;
  }

  const message =
    payload?.error?.message ?? "Something went wrong. Please try again.";

  return new OrdersApiError(response.status, message, {
    ...(payload?.error?.code ? { code: payload.error.code } : {}),
    ...(payload?.error?.details ? { details: payload.error.details } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
}

/** Reads one order's detail through the same origin `/api/orders` proxy. */
export async function fetchOrderDetail(
  orderNumber: string,
): Promise<OrderDetailDto> {
  const response = await fetch(
    `/api/orders/${encodeURIComponent(orderNumber)}`,
    {
      method: "GET",
      cache: "no-store",
      credentials: "include",
    },
  );

  if (!response.ok) {
    throw await parseError(response);
  }

  const body = (await response.json()) as OrderDetailResponse;
  return body.data;
}

/** Reads the signed in customer's latest orders. */
export async function fetchRecentOrders(): Promise<OrderSummaryDto[]> {
  const response = await fetch("/api/orders", {
    method: "GET",
    cache: "no-store",
    credentials: "include",
  });

  if (!response.ok) {
    throw await parseError(response);
  }

  const body = (await response.json()) as OrderListResponse;
  return body.orders;
}
