import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import {
  PaymentProviderError,
  WebhookSignatureError,
} from "../application/checkout/errors.js";
import type {
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentSnapshot,
  PaymentIntentStatus,
  VerifiedWebhookEvent,
} from "../application/checkout/ports.js";
import type { CheckoutCurrency } from "../domain/checkout/index.js";

/** Deterministic local webhook signing secret used when `STRIPE_TRANSPORT=fake` has no env secret. */
export const FAKE_STRIPE_WEBHOOK_SECRET =
  "whsec_fake_crochet_peakz_local_test_secret";

/** Recorded refund entry inside `FakeStripeGateway`. */
export interface FakeRefundRecord {
  refundId: string;
  providerReference: string;
  idempotencyKey: string;
}

/**
 * In memory `PaymentGateway` used by automated tests and Playwright runs when
 * `STRIPE_TRANSPORT=fake`. Generates and verifies real Stripe webhook signatures
 * via `Stripe.webhooks.generateTestHeaderString` and `constructEvent`.
 */
export class FakeStripeGateway implements PaymentGateway {
  readonly mode = "fake" as const;
  private readonly stripe: Stripe;
  readonly webhookSecret: string;

  private sequence = 0;
  private eventSequence = 0;
  private refundSequence = 0;
  private readonly intents = new Map<string, PaymentIntentSnapshot>();
  private readonly intentsByIdempotencyKey = new Map<string, string>();
  private readonly refundsByIdempotencyKey = new Map<
    string,
    FakeRefundRecord
  >();
  private readonly createHistory: CreatePaymentIntentInput[] = [];
  private nextCreateError: Error | null = null;
  private nextCancelError: Error | null = null;
  private nextRetrieveError: Error | null = null;

  constructor(webhookSecret?: string | null) {
    this.webhookSecret = webhookSecret?.trim() || FAKE_STRIPE_WEBHOOK_SECRET;
    this.stripe = new Stripe("sk_test_fake_crochet_peakz_00000000000000");
  }

  /** Clears all in memory intents, refunds, and queued errors. */
  reset(): void {
    this.sequence = 0;
    this.eventSequence = 0;
    this.refundSequence = 0;
    this.intents.clear();
    this.intentsByIdempotencyKey.clear();
    this.refundsByIdempotencyKey.clear();
    this.createHistory.length = 0;
    this.nextCreateError = null;
    this.nextCancelError = null;
    this.nextRetrieveError = null;
  }

  /** Queues a one shot error for the next `createPaymentIntent` call. */
  setNextCreateError(error: Error | null): void {
    this.nextCreateError = error;
  }

  /** Queues a one shot error for the next `cancelPaymentIntent` call. */
  setNextCancelError(error: Error | null): void {
    this.nextCancelError = error;
  }

  /** Queues a one shot error for the next `retrievePaymentIntent` call. */
  setNextRetrieveError(error: Error | null): void {
    this.nextRetrieveError = error;
  }

  /** Updates an existing in memory PaymentIntent for test scenarios. */
  setIntentState(
    providerReference: string,
    patch: Partial<
      Pick<
        PaymentIntentSnapshot,
        "status" | "amountReceived" | "lastPaymentError" | "currency" | "amount"
      >
    >,
  ): PaymentIntentSnapshot {
    const existing = this.intents.get(providerReference);
    if (!existing) {
      throw new Error(`FakeStripeGateway: unknown intent ${providerReference}`);
    }
    const updated: PaymentIntentSnapshot = {
      ...existing,
      ...patch,
    };
    this.intents.set(providerReference, updated);
    return { ...updated };
  }

  /** Returns a copy of every recorded refund call. */
  getRefunds(): FakeRefundRecord[] {
    return [...this.refundsByIdempotencyKey.values()];
  }

  /** Returns a copy of every `createPaymentIntent` input seen by the fake. */
  getCreateHistory(): readonly CreatePaymentIntentInput[] {
    return this.createHistory;
  }

  /** Returns a copy of an existing intent snapshot, if present. */
  getIntent(providerReference: string): PaymentIntentSnapshot | undefined {
    const intent = this.intents.get(providerReference);
    return intent ? { ...intent } : undefined;
  }

  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentSnapshot> {
    this.createHistory.push(input);

    if (this.nextCreateError) {
      const error = this.nextCreateError;
      this.nextCreateError = null;
      return Promise.reject(error);
    }

    const existingId = this.intentsByIdempotencyKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.intents.get(existingId);
      if (existing) {
        return Promise.resolve({ ...existing });
      }
    }

    this.sequence += 1;
    const id = `pi_fake_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const snapshot: PaymentIntentSnapshot = {
      id,
      clientSecret: `${id}_secret_fake_${String(this.sequence)}`,
      status: "requires_payment_method",
      amount: input.amountMinor,
      amountReceived: 0,
      currency: input.currency,
      metadata: {
        orderId: input.metadata.orderId,
        orderNumber: input.metadata.orderNumber,
        userId: input.metadata.userId,
      },
      lastPaymentError: null,
    };

    this.intents.set(id, snapshot);
    this.intentsByIdempotencyKey.set(input.idempotencyKey, id);
    return Promise.resolve({ ...snapshot });
  }

  retrievePaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    if (this.nextRetrieveError) {
      const error = this.nextRetrieveError;
      this.nextRetrieveError = null;
      return Promise.reject(error);
    }

    const existing = this.intents.get(providerReference);
    if (!existing) {
      return Promise.reject(
        new PaymentProviderError(
          `Unknown fake PaymentIntent: ${providerReference}`,
        ),
      );
    }
    return Promise.resolve({ ...existing });
  }

  cancelPaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    if (this.nextCancelError) {
      const error = this.nextCancelError;
      this.nextCancelError = null;
      return Promise.reject(error);
    }

    const existing = this.intents.get(providerReference);
    if (!existing) {
      return Promise.reject(
        new PaymentProviderError(
          `Unknown fake PaymentIntent: ${providerReference}`,
        ),
      );
    }

    if (existing.status === "processing" || existing.status === "succeeded") {
      return Promise.resolve({ ...existing });
    }

    const updated: PaymentIntentSnapshot = {
      ...existing,
      status: "canceled",
    };
    this.intents.set(providerReference, updated);
    return Promise.resolve({ ...updated });
  }

  refundPaymentIntent(
    providerReference: string,
    idempotencyKey: string,
  ): Promise<{ refundId: string }> {
    const existing = this.refundsByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      return Promise.resolve({ refundId: existing.refundId });
    }

    this.refundSequence += 1;
    const record: FakeRefundRecord = {
      refundId: `re_fake_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      providerReference,
      idempotencyKey,
    };
    this.refundsByIdempotencyKey.set(idempotencyKey, record);
    return Promise.resolve({ refundId: record.refundId });
  }

  /**
   * Builds a Stripe shaped webhook JSON payload and signs it with Stripe's
   * `generateTestHeaderString` so tests exercise the real webhook endpoint.
   */
  buildSignedWebhookPayload(options: {
    type: string;
    providerReference?: string;
    eventId?: string;
    createdAt?: Date;
    amount?: number;
    amountReceived?: number;
    currency?: CheckoutCurrency;
    metadata?: Record<string, string>;
    failureCode?: string | null;
    failureMessage?: string;
    statusOverride?: PaymentIntentStatus;
  }): { payload: string; signature: string; eventId: string } {
    this.eventSequence += 1;
    const eventId =
      options.eventId ??
      `evt_fake_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const created = Math.floor(
      (options.createdAt?.getTime() ?? Date.now()) / 1000,
    );

    const existing = options.providerReference
      ? this.intents.get(options.providerReference)
      : undefined;

    const intentId =
      options.providerReference ?? existing?.id ?? "pi_fake_missing";
    const amount = options.amount ?? existing?.amount ?? 0;
    const currency = (
      options.currency ??
      existing?.currency ??
      "BDT"
    ).toLowerCase();
    const metadata = options.metadata ?? existing?.metadata ?? {};

    let status: PaymentIntentStatus =
      options.statusOverride ?? existing?.status ?? "requires_payment_method";
    let amountReceived =
      options.amountReceived ?? existing?.amountReceived ?? 0;
    let lastPaymentError: Record<string, unknown> | null = null;

    if (options.type === "payment_intent.succeeded") {
      status = options.statusOverride ?? "succeeded";
      amountReceived = options.amountReceived ?? amount;
      if (existing) {
        this.setIntentState(existing.id, {
          status: "succeeded",
          amountReceived,
          lastPaymentError: null,
        });
      }
    } else if (options.type === "payment_intent.payment_failed") {
      status = options.statusOverride ?? "requires_payment_method";
      const code = options.failureCode ?? "card_declined";
      const message = options.failureMessage ?? "Your card was declined.";
      lastPaymentError = {
        decline_code: code,
        code,
        message,
      };
      if (existing) {
        this.setIntentState(existing.id, {
          status: "requires_payment_method",
          lastPaymentError: { code, message },
        });
      }
    } else if (options.type === "payment_intent.canceled") {
      status = options.statusOverride ?? "canceled";
      if (existing) {
        this.setIntentState(existing.id, { status: "canceled" });
      }
    }

    const eventBody = {
      id: eventId,
      object: "event",
      api_version: "2026-11-18.endive",
      created,
      type: options.type,
      data: {
        object: {
          id: intentId,
          object: "payment_intent",
          amount,
          amount_received: amountReceived,
          currency,
          status,
          client_secret: existing?.clientSecret ?? null,
          metadata,
          last_payment_error: lastPaymentError,
        },
      },
    };

    const payload = JSON.stringify(eventBody);
    const signature = this.stripe.webhooks.generateTestHeaderString({
      payload,
      secret: this.webhookSecret,
    });

    return { payload, signature, eventId };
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

    let paymentIntent: PaymentIntentSnapshot | null = null;
    if (
      event.type === "payment_intent.succeeded" ||
      event.type === "payment_intent.payment_failed" ||
      event.type === "payment_intent.canceled"
    ) {
      const obj = event.data.object;
      const metadata: Record<string, string> = {};
      for (const [key, value] of Object.entries(obj.metadata)) {
        if (typeof value === "string") {
          metadata[key] = value;
        }
      }
      const err = obj.last_payment_error;
      paymentIntent = {
        id: obj.id,
        clientSecret: obj.client_secret ?? null,
        status: obj.status as PaymentIntentStatus,
        amount: obj.amount,
        amountReceived: obj.amount_received,
        currency: obj.currency.toUpperCase() === "USD" ? "USD" : "BDT",
        metadata,
        lastPaymentError: err
          ? {
              code: err.decline_code ?? err.code ?? null,
              message: err.message ?? "Your card could not be charged",
            }
          : null,
      };
    }

    return {
      id: event.id,
      type: event.type,
      createdAt: new Date(event.created * 1000),
      paymentIntent,
    };
  }
}
