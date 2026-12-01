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
  VerifiedWebhookEvent,
} from "../../application/checkout/ports.js";
import type { CheckoutCurrency } from "../../domain/checkout/index.js";

/** Pinned Stripe API version matching the installed `stripe` SDK. */
export const PINNED_STRIPE_API_VERSION: Stripe.LatestApiVersion =
  "2026-11-18.endive";

function toCheckoutCurrency(currency: string): CheckoutCurrency {
  const upper = currency.toUpperCase();
  if (upper === "USD") {
    return "USD";
  }
  return "BDT";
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
    currency: toCheckoutCurrency(intent.currency),
    metadata,
    lastPaymentError,
  };
}

/**
 * Stripe SDK adapter implementing the checkout `PaymentGateway` port.
 * All Stripe SDK types stay strictly inside this infrastructure module.
 */
export class StripePaymentGateway implements PaymentGateway {
  readonly mode = "stripe" as const;
  private readonly stripe: Stripe;
  private readonly webhookSecret: string;

  constructor(secretKey: string, webhookSecret: string) {
    this.stripe = new Stripe(secretKey, {
      apiVersion: PINNED_STRIPE_API_VERSION,
    });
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
  ): Promise<{ refundId: string }> {
    try {
      const refund = await this.stripe.refunds.create(
        { payment_intent: providerReference },
        { idempotencyKey },
      );
      return { refundId: refund.id };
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

    return {
      id: event.id,
      type: event.type,
      createdAt: new Date(event.created * 1000),
      paymentIntent,
    };
  }
}
