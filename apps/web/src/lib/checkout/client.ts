import type {
  CheckoutOrderCreateResponseDto,
  CheckoutOrderStatusDto,
  CheckoutOrderStatusResponse,
  CheckoutPayloadDto,
  CheckoutQuoteDto,
  CheckoutResponse,
  CreateCheckoutOrderInput,
  CreateCheckoutOrderResponse,
  CurrencyCode,
  FakeStripeEventOutcome,
} from "@crochet-peakz/shared";

interface ApiErrorPayload {
  error?: {
    message?: string;
    statusCode?: number;
    code?: string;
    details?: Record<string, unknown>;
  };
}

/** Typed browser error thrown by checkout proxy calls. */
export class CheckoutApiError extends Error {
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
    this.name = "CheckoutApiError";
    this.status = status;
    this.code = options?.code;
    this.details = options?.details;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }

  /** Extracts the fresh server quote attached to a 409 `CHECKOUT_CHANGED` error. */
  getQuoteDetail(): CheckoutQuoteDto | null {
    const candidate = this.details?.["quote"];
    if (candidate && typeof candidate === "object") {
      return candidate as CheckoutQuoteDto;
    }
    return null;
  }

  /** Extracts the `orderNumber` attached to a 409 `PAYMENT_IN_PROGRESS` error. */
  getOrderNumberDetail(): string | null {
    const candidate = this.details?.["orderNumber"];
    return typeof candidate === "string" ? candidate : null;
  }
}

async function parseError(response: Response): Promise<CheckoutApiError> {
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

  return new CheckoutApiError(response.status, message, {
    ...(payload?.error?.code ? { code: payload.error.code } : {}),
    ...(payload?.error?.details ? { details: payload.error.details } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
}

/** Requotes checkout via the same origin `/api/checkout` proxy. */
export async function fetchCheckoutQuote(params: {
  currency: CurrencyCode;
  country: string;
}): Promise<CheckoutPayloadDto> {
  const query = new URLSearchParams({
    currency: params.currency,
    country: params.country,
  });
  const response = await fetch(`/api/checkout?${query.toString()}`, {
    method: "GET",
    cache: "no-store",
    credentials: "include",
  });

  if (!response.ok) {
    throw await parseError(response);
  }

  const body = (await response.json()) as CheckoutResponse;
  return body.data;
}

/** Creates, reuses, or replaces the customer's pending checkout order. */
export async function postCheckoutOrder(
  input: CreateCheckoutOrderInput,
): Promise<CheckoutOrderCreateResponseDto> {
  const response = await fetch("/api/checkout/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
    credentials: "include",
  });

  if (!response.ok) {
    throw await parseError(response);
  }

  const body = (await response.json()) as CreateCheckoutOrderResponse;
  return body.data;
}

/** Reads the customer's order status (triggers server side reconcile when pending). */
export async function fetchCheckoutOrderStatus(
  orderNumber: string,
): Promise<CheckoutOrderStatusDto> {
  const response = await fetch(
    `/api/checkout/orders/${encodeURIComponent(orderNumber)}`,
    {
      method: "GET",
      cache: "no-store",
      credentials: "include",
    },
  );

  if (!response.ok) {
    throw await parseError(response);
  }

  const body = (await response.json()) as CheckoutOrderStatusResponse;
  return body.data;
}

/** Requests a fresh verification email from the auth proxy (AC-3). */
export async function postResendVerification(
  email: string,
): Promise<
  { ok: true } | { ok: false; retryAfterSeconds?: number; message: string }
> {
  try {
    const response = await fetch("/api/auth/resend-verification", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
      cache: "no-store",
      credentials: "include",
    });

    if (response.ok) {
      return { ok: true };
    }

    const err = await parseError(response);
    return {
      ok: false,
      ...(err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : {}),
      message: err.message,
    };
  } catch {
    return {
      ok: false,
      message: "Could not send a verification link. Try again.",
    };
  }
}

/** Triggers a signed fake Stripe webhook in `STRIPE_TRANSPORT=fake` test mode. */
export async function postFakeStripeEvent(
  orderNumber: string,
  outcome: FakeStripeEventOutcome,
): Promise<void> {
  const response = await fetch("/api/checkout/test-events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderNumber, outcome }),
    cache: "no-store",
    credentials: "include",
  });

  if (!response.ok) {
    throw await parseError(response);
  }

  // Consume the body so the browser completes the transfer cleanly and
  // Playwright can read `eventId` from the finished response.
  await response.text().catch(() => undefined);
}
