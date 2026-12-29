import type { CheckoutQuoteDto } from "@crochet-peakz/shared";

/**
 * Thrown by a payment gateway adapter when Stripe rejects an amount as below
 * its minimum chargeable threshold (`amount_too_small`).
 */
export class PaymentAmountTooSmallError extends Error {
  constructor(message = "Order total is below the minimum payment amount.") {
    super(message);
    this.name = "PaymentAmountTooSmallError";
  }
}

/**
 * Thrown by a payment gateway adapter on transient network or upstream errors.
 */
export class PaymentProviderError extends Error {
  constructor(
    message = "Payment provider is temporarily unavailable. Please try again.",
  ) {
    super(message);
    this.name = "PaymentProviderError";
  }
}

/**
 * Thrown when an inbound webhook carries a missing or invalid signature.
 */
export class WebhookSignatureError extends Error {
  constructor(message = "Invalid Stripe webhook signature.") {
    super(message);
    this.name = "WebhookSignatureError";
  }
}

/**
 * Thrown when a duplicate webhook delivery arrives while the first claim for
 * the same event is still in flight, so the route answers a transient 5xx and
 * Stripe retries after the grace window instead of treating the event as done.
 */
export class WebhookInProgressError extends Error {
  constructor() {
    super("Stripe webhook event is already being processed.");
    this.name = "WebhookInProgressError";
  }
}

/**
 * Thrown inside a stock reservation transaction when a conditional stock
 * decrement affects 0 rows so the repository rolls back the transaction cleanly.
 */
export class InsufficientStockRollbackError extends Error {
  constructor() {
    super("Insufficient stock during conditional reservation");
    this.name = "InsufficientStockRollbackError";
  }
}

/**
 * Application layer error with HTTP status code, stable machine code, and
 * optional structured details mapped cleanly by the checkout presentation layer.
 */
export class CheckoutApplicationError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CheckoutApplicationError";
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** Factory for 503 `PAYMENTS_DISABLED`. */
export function paymentsDisabledError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    503,
    "PAYMENTS_DISABLED",
    "Payments are not set up right now.",
  );
}

/** Factory for 403 `EMAIL_UNVERIFIED`. */
export function emailUnverifiedError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    403,
    "EMAIL_UNVERIFIED",
    "Verify your email to check out.",
  );
}

/** Factory for 422 `SHIPPING_UNAVAILABLE`. */
export function shippingUnavailableError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    422,
    "SHIPPING_UNAVAILABLE",
    "We can't ship to this country yet.",
  );
}

/** Factory for 422 `CART_NOT_READY`. */
export function cartNotReadyError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    422,
    "CART_NOT_READY",
    "Your cart is empty or contains unavailable items.",
  );
}

/** Factory for 422 `AMOUNT_TOO_SMALL`. */
export function amountTooSmallError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    422,
    "AMOUNT_TOO_SMALL",
    "Order total is below the minimum payment amount.",
  );
}

/** Factory for 409 `PAYMENT_IN_PROGRESS`. */
export function paymentInProgressError(
  orderNumber: string,
): CheckoutApplicationError {
  return new CheckoutApplicationError(
    409,
    "PAYMENT_IN_PROGRESS",
    "A payment for this order is already in progress.",
    { orderNumber },
  );
}

/** Factory for 409 `CHECKOUT_CHANGED`, carrying the fresh server quote when available. */
export function checkoutChangedError(
  quote?: CheckoutQuoteDto,
): CheckoutApplicationError {
  return new CheckoutApplicationError(
    409,
    "CHECKOUT_CHANGED",
    "Your order changed. Review the new total and press Pay again.",
    quote ? { quote } : undefined,
  );
}

/** Factory for 502 `PAYMENT_PROVIDER_ERROR`. */
export function paymentProviderHttpError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    502,
    "PAYMENT_PROVIDER_ERROR",
    "Payment provider is temporarily unavailable. Please try again.",
  );
}

/** Factory for 404 when an order does not exist or belongs to another customer. */
export function orderNotFoundError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    404,
    "ORDER_NOT_FOUND",
    "Order not found.",
  );
}

/** Factory for 400 when an order number fails format validation. */
export function invalidOrderNumberError(): CheckoutApplicationError {
  return new CheckoutApplicationError(
    400,
    "INVALID_ORDER_NUMBER",
    "Order number format is invalid.",
  );
}
