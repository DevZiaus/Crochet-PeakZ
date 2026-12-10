import Stripe from "stripe";
import {
  PaymentAmountTooSmallError,
  PaymentProviderError,
  WebhookSignatureError,
} from "../../application/checkout/errors.js";
import type {
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentSnapshot,
  PaymentIntentStatus,
  RefundSnapshot,
  VerifiedWebhookEvent,
} from "../../application/checkout/ports.js";
import type { CheckoutGatewayRefundStatus } from "../../domain/checkout/index.js";

/** Pinned Stripe API version matching the installed `stripe` SDK. */
export const PINNED_STRIPE_API_VERSION: Stripe.LatestApiVersion =
  "2026-11-18.endive";

function normalizeStripeCurrency(currency: string): string {
  return currency.trim().toUpperCase();
}

function toGatewayRefundStatus(
  status: string | null | undefined,
): CheckoutGatewayRefundStatus {
  if (
    status === "succeeded" ||
    status === "pending" ||
    status === "requires_action" ||
    status === "failed" ||
    status === "canceled"
  ) {
    return status;
  }
  return "pending";
}

function toRefundSnapshot(refund: Stripe.Refund): RefundSnapshot {
  const paymentIntentId =
    typeof refund.payment_intent === "string"
      ? refund.payment_intent
      : (refund.payment_intent?.id ?? null);
  const amount =
    typeof refund.amount === "number" && Number.isInteger(refund.amount)
      ? refund.amount
      : null;
  const currency =
    typeof refund.currency === "string" && refund.currency.trim().length > 0
      ? normalizeStripeCurrency(refund.currency)
      : null;
  const metadata: Record<string, string> = {};
  if (refund.metadata) {
    for (const [key, value] of Object.entries(refund.metadata)) {
      if (typeof value === "string") {
        metadata[key] = value;
      }
    }
  }

  return {
    id: refund.id,
    paymentIntentId,
    amount,
    currency,
    status: toGatewayRefundStatus(refund.status),
    failureReason: refund.failure_reason ?? null,
    metadata,
  };
}

function toPaymentIntentSnapshot(
  intent: Stripe.PaymentIntent,
): PaymentIntentSnapshot {
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(intent.metadata)) {
    if (typeof value === "string") {
      metadata[key] = value;
    }
  }

  const lastError = intent.last_payment_error;
  const lastPaymentError = lastError
    ? {
        code: lastError.decline_code ?? lastError.code ?? null,
        message: lastError.message ?? "Your card could not be charged",
      }
    : null;

  return {
    id: intent.id,
    clientSecret: intent.client_secret ?? null,
    status: intent.status as PaymentIntentStatus,
    amount: intent.amount,
    amountReceived: intent.amount_received,
    currency: normalizeStripeCurrency(intent.currency),
    metadata,
    lastPaymentError,
  };
}

/** Optional Stripe SDK client overrides (used in tests for deterministic HTTP stubs). */
export interface StripePaymentGatewayOptions {
  httpClient?: Stripe.StripeConfig["httpClient"];
  maxNetworkRetries?: number;
}

/**
 * Stripe SDK adapter implementing the checkout `PaymentGateway` port.
 * All Stripe SDK types stay strictly inside this infrastructure module.
 */
export class StripePaymentGateway implements PaymentGateway {
  readonly mode = "stripe" as const;
  private readonly stripe: Stripe;
  private readonly webhookSecret: string;

  constructor(
    secretKey: string,
    webhookSecret: string,
    options?: StripePaymentGatewayOptions,
  ) {
    const config: Stripe.StripeConfig = {
      apiVersion: PINNED_STRIPE_API_VERSION,
    };
    if (options?.httpClient) {
      config.httpClient = options.httpClient;
    }
    if (options?.maxNetworkRetries !== undefined) {
      config.maxNetworkRetries = options.maxNetworkRetries;
    }
    this.stripe = new Stripe(secretKey, config);
    this.webhookSecret = webhookSecret;
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentSnapshot> {
    try {
      const intent = await this.stripe.paymentIntents.create(
        {
          amount: input.amountMinor,
          currency: input.currency.toLowerCase(),
          allowed_payment_method_types: [...input.paymentMethodTypes],
          receipt_email: input.receiptEmail,
          metadata: {
            orderId: input.metadata.orderId,
            orderNumber: input.metadata.orderNumber,
            userId: input.metadata.userId,
          },
        },
        {
          idempotencyKey: input.idempotencyKey,
        },
      );

      return toPaymentIntentSnapshot(intent);
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === "amount_too_small"
      ) {
        throw new PaymentAmountTooSmallError(error.message);
      }
      throw new PaymentProviderError();
    }
  }

  async retrievePaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    try {
      const intent =
        await this.stripe.paymentIntents.retrieve(providerReference);
      return toPaymentIntentSnapshot(intent);
    } catch {
      throw new PaymentProviderError();
    }
  }

  async cancelPaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    try {
      const intent = await this.stripe.paymentIntents.cancel(providerReference);
      return toPaymentIntentSnapshot(intent);
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === "payment_intent_unexpected_state"
      ) {
        // Re-read the current state (already canceled, processing, or succeeded)
        // so callers can branch accurately without losing state.
        return this.retrievePaymentIntent(providerReference);
      }
      throw new PaymentProviderError();
    }
  }

  async refundPaymentIntent(
    providerReference: string,
    idempotencyKey: string,
    metadata?: Record<string, string>,
  ): Promise<RefundSnapshot> {
    try {
      const refund = await this.stripe.refunds.create(
        {
          payment_intent: providerReference,
          ...(metadata ? { metadata } : {}),
        },
        { idempotencyKey },
      );
      return toRefundSnapshot(refund);
    } catch {
      throw new PaymentProviderError();
    }
  }

  async retrieveRefund(refundId: string): Promise<RefundSnapshot> {
    try {
      const refund = await this.stripe.refunds.retrieve(refundId);
      return toRefundSnapshot(refund);
    } catch {
      throw new PaymentProviderError();
    }
  }

  verifyWebhookEvent(
    rawBody: Buffer,
    signatureHeader: string,
  ): VerifiedWebhookEvent {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        this.webhookSecret,
      );
    } catch {
      throw new WebhookSignatureError();
    }

    const paymentIntent =
      event.type === "payment_intent.succeeded" ||
      event.type === "payment_intent.payment_failed" ||
      event.type === "payment_intent.canceled"
        ? toPaymentIntentSnapshot(event.data.object)
        : null;

    const refund =
      event.type === "refund.updated" ||
      event.type === "refund.failed" ||
      event.type === "charge.refund.updated"
        ? toRefundSnapshot(event.data.object)
        : null;

    return {
      id: event.id,
      type: event.type,
      createdAt: new Date(event.created * 1000),
      paymentIntent,
      refund,
    };
  }
}
