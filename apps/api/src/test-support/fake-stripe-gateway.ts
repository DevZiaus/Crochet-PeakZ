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
  RefundSnapshot,
  VerifiedWebhookEvent,
} from "../application/checkout/ports.js";
import type { CheckoutGatewayRefundStatus } from "../domain/checkout/index.js";

/** Deterministic local webhook signing secret used when `STRIPE_TRANSPORT=fake` has no env secret. */
export const FAKE_STRIPE_WEBHOOK_SECRET =
  "whsec_fake_crochet_peakz_local_test_secret";

function toFailureFingerprint(input: {
  chargeId: string | null;
  requestLogUrl: string | null;
  paymentMethodId: string | null;
  code: string;
}): string | null {
  if (input.chargeId) {
    return `charge:${input.chargeId}`;
  }
  if (input.requestLogUrl) {
    return `request:${input.requestLogUrl}`;
  }
  if (input.paymentMethodId) {
    return `method:${input.paymentMethodId}:${input.code}`;
  }
  return null;
}

/** Recorded refund entry inside `FakeStripeGateway`. */
export interface FakeRefundRecord {
  refundId: string;
  providerReference: string;
  idempotencyKey: string;
  amount: number;
  currency: string;
  status: CheckoutGatewayRefundStatus;
  failureReason: string | null;
  metadata: Record<string, string>;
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
  private readonly refundsById = new Map<string, FakeRefundRecord>();
  private readonly createHistory: CreatePaymentIntentInput[] = [];
  private nextCreateError: Error | null = null;
  private nextCancelError: Error | null = null;
  private nextRetrieveError: Error | null = null;
  private nextRefundError: Error | null = null;
  private nextRefundOutcome: {
    status: CheckoutGatewayRefundStatus;
    failureReason?: string | null;
    amount?: number | null;
    currency?: string | null;
  } | null = null;
  private readonly retrieveErrorsByIntent = new Map<string, Error>();
  private createInterceptor:
    | ((
        input: CreatePaymentIntentInput,
        defaultCreate: () => Promise<PaymentIntentSnapshot>,
      ) => Promise<PaymentIntentSnapshot>)
    | null = null;
  private retrieveInterceptor:
    | ((
        providerReference: string,
        defaultRetrieve: () => Promise<PaymentIntentSnapshot>,
      ) => Promise<PaymentIntentSnapshot>)
    | null = null;
  private cancelInterceptor:
    | ((
        providerReference: string,
        defaultCancel: () => Promise<PaymentIntentSnapshot>,
      ) => Promise<PaymentIntentSnapshot>)
    | null = null;
  private refundInterceptor:
    | ((
        providerReference: string,
        idempotencyKey: string,
        defaultRefund: () => Promise<RefundSnapshot>,
      ) => Promise<RefundSnapshot>)
    | null = null;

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
    this.refundsById.clear();
    this.createHistory.length = 0;
    this.nextCreateError = null;
    this.nextCancelError = null;
    this.nextRetrieveError = null;
    this.nextRefundError = null;
    this.nextRefundOutcome = null;
    this.retrieveErrorsByIntent.clear();
    this.createInterceptor = null;
    this.retrieveInterceptor = null;
    this.cancelInterceptor = null;
    this.refundInterceptor = null;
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

  /** Queues a one shot error for the next `refundPaymentIntent` call. */
  setNextRefundError(error: Error | null): void {
    this.nextRefundError = error;
  }

  /** Queues a one shot initial status for the next new `refundPaymentIntent` call. */
  setNextRefundOutcome(
    outcome: {
      status: CheckoutGatewayRefundStatus;
      failureReason?: string | null;
      amount?: number | null;
      currency?: string | null;
    } | null,
  ): void {
    this.nextRefundOutcome = outcome;
  }

  /** Updates an existing in memory refund for asynchronous status test scenarios. */
  setRefundState(
    refundId: string,
    patch: Partial<
      Pick<
        FakeRefundRecord,
        "status" | "failureReason" | "amount" | "currency" | "providerReference"
      >
    >,
  ): FakeRefundRecord {
    const existing = this.refundsById.get(refundId);
    if (!existing) {
      throw new Error(`FakeStripeGateway: unknown refund ${refundId}`);
    }
    const updated: FakeRefundRecord = {
      ...existing,
      ...patch,
      currency:
        patch.currency !== undefined
          ? patch.currency.trim().toUpperCase()
          : existing.currency,
    };
    this.refundsById.set(refundId, updated);
    this.refundsByIdempotencyKey.set(updated.idempotencyKey, updated);
    return { ...updated };
  }

  /** Configures a persistent retrieve error for a specific PaymentIntent ID. */
  setRetrieveErrorForIntent(
    providerReference: string,
    error: Error | null,
  ): void {
    if (error === null) {
      this.retrieveErrorsByIntent.delete(providerReference);
      return;
    }
    this.retrieveErrorsByIntent.set(providerReference, error);
  }

  /** Installs an optional test interceptor around `createPaymentIntent`. */
  setCreateInterceptor(
    interceptor:
      | ((
          input: CreatePaymentIntentInput,
          defaultCreate: () => Promise<PaymentIntentSnapshot>,
        ) => Promise<PaymentIntentSnapshot>)
      | null,
  ): void {
    this.createInterceptor = interceptor;
  }

  /** Installs an optional test interceptor around `retrievePaymentIntent`. */
  setRetrieveInterceptor(
    interceptor:
      | ((
          providerReference: string,
          defaultRetrieve: () => Promise<PaymentIntentSnapshot>,
        ) => Promise<PaymentIntentSnapshot>)
      | null,
  ): void {
    this.retrieveInterceptor = interceptor;
  }

  /** Installs an optional test interceptor around `cancelPaymentIntent`. */
  setCancelInterceptor(
    interceptor:
      | ((
          providerReference: string,
          defaultCancel: () => Promise<PaymentIntentSnapshot>,
        ) => Promise<PaymentIntentSnapshot>)
      | null,
  ): void {
    this.cancelInterceptor = interceptor;
  }

  /** Installs an optional test interceptor around `refundPaymentIntent`. */
  setRefundInterceptor(
    interceptor:
      | ((
          providerReference: string,
          idempotencyKey: string,
          defaultRefund: () => Promise<RefundSnapshot>,
        ) => Promise<RefundSnapshot>)
      | null,
  ): void {
    this.refundInterceptor = interceptor;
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
    const defaultCreate = (): Promise<PaymentIntentSnapshot> => {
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
    };

    if (this.createInterceptor) {
      return this.createInterceptor(input, defaultCreate);
    }
    return defaultCreate();
  }

  retrievePaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    const defaultRetrieve = (): Promise<PaymentIntentSnapshot> => {
      if (this.nextRetrieveError) {
        const error = this.nextRetrieveError;
        this.nextRetrieveError = null;
        return Promise.reject(error);
      }

      const persistentError =
        this.retrieveErrorsByIntent.get(providerReference);
      if (persistentError) {
        return Promise.reject(persistentError);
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
    };

    if (this.retrieveInterceptor) {
      return this.retrieveInterceptor(providerReference, defaultRetrieve);
    }
    return defaultRetrieve();
  }

  cancelPaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    const defaultCancel = (): Promise<PaymentIntentSnapshot> => {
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
    };

    if (this.cancelInterceptor) {
      return this.cancelInterceptor(providerReference, defaultCancel);
    }
    return defaultCancel();
  }

  refundPaymentIntent(
    providerReference: string,
    idempotencyKey: string,
    metadata?: Record<string, string>,
  ): Promise<RefundSnapshot> {
    const defaultRefund = (): Promise<RefundSnapshot> => {
      if (this.nextRefundError) {
        const error = this.nextRefundError;
        this.nextRefundError = null;
        return Promise.reject(error);
      }

      const existing = this.refundsByIdempotencyKey.get(idempotencyKey);
      if (existing) {
        return Promise.resolve({
          id: existing.refundId,
          paymentIntentId: existing.providerReference,
          amount: existing.amount,
          currency: existing.currency,
          status: existing.status,
          failureReason: existing.failureReason,
          metadata: { ...existing.metadata },
        });
      }

      this.refundSequence += 1;
      const queued = this.nextRefundOutcome;
      this.nextRefundOutcome = null;
      const intent = this.intents.get(providerReference);
      const amount =
        queued?.amount !== undefined && queued.amount !== null
          ? queued.amount
          : intent?.amountReceived || intent?.amount || 0;
      const currency =
        queued?.currency !== undefined && queued.currency !== null
          ? queued.currency.trim().toUpperCase()
          : (intent?.currency ?? "BDT");
      const record: FakeRefundRecord = {
        refundId: `re_fake_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        providerReference,
        idempotencyKey,
        amount,
        currency,
        status: queued?.status ?? "succeeded",
        failureReason: queued?.failureReason ?? null,
        metadata: { ...(metadata ?? {}) },
      };
      this.refundsByIdempotencyKey.set(idempotencyKey, record);
      this.refundsById.set(record.refundId, record);
      return Promise.resolve({
        id: record.refundId,
        paymentIntentId: record.providerReference,
        amount: queued?.amount === null ? null : record.amount,
        currency: queued?.currency === null ? null : record.currency,
        status: record.status,
        failureReason: record.failureReason,
        metadata: { ...record.metadata },
      });
    };

    if (this.refundInterceptor) {
      return this.refundInterceptor(
        providerReference,
        idempotencyKey,
        defaultRefund,
      );
    }
    return defaultRefund();
  }

  retrieveRefund(refundId: string): Promise<RefundSnapshot> {
    const existing = this.refundsById.get(refundId);
    if (!existing) {
      return Promise.reject(
        new PaymentProviderError(`Unknown fake Refund: ${refundId}`),
      );
    }
    return Promise.resolve({
      id: existing.refundId,
      paymentIntentId: existing.providerReference,
      amount: existing.amount,
      currency: existing.currency,
      status: existing.status,
      failureReason: existing.failureReason,
      metadata: { ...existing.metadata },
    });
  }

  /**
   * Builds a Stripe shaped refund webhook (`refund.updated`, `refund.failed`,
   * or `charge.refund.updated`) signed with Stripe's test header generator.
   */
  buildSignedRefundWebhookPayload(options: {
    type: "refund.updated" | "refund.failed" | "charge.refund.updated";
    refundId: string;
    providerReference?: string | null;
    status: CheckoutGatewayRefundStatus;
    failureReason?: string | null;
    amount?: number | null;
    currency?: string | null;
    metadata?: Record<string, string>;
    eventId?: string;
    createdAt?: Date;
  }): { payload: string; signature: string; eventId: string } {
    this.eventSequence += 1;
    const eventId =
      options.eventId ??
      `evt_fake_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const created = Math.floor(
      (options.createdAt?.getTime() ?? Date.now()) / 1000,
    );
    const existing = this.refundsById.get(options.refundId);
    const hasTamperedField =
      existing !== undefined &&
      ((options.amount !== undefined && options.amount !== existing.amount) ||
        (options.currency !== undefined &&
          options.currency?.trim().toUpperCase() !== existing.currency) ||
        (options.providerReference !== undefined &&
          options.providerReference !== existing.providerReference));
    if (existing && !hasTamperedField) {
      this.setRefundState(options.refundId, {
        status: options.status,
        failureReason: options.failureReason ?? null,
      });
    }

    const paymentIntentId =
      options.providerReference !== undefined
        ? options.providerReference
        : (existing?.providerReference ?? null);
    const linkedIntent = paymentIntentId
      ? this.intents.get(paymentIntentId)
      : undefined;
    const amount =
      options.amount !== undefined
        ? options.amount
        : (existing?.amount ??
          (linkedIntent
            ? linkedIntent.amountReceived || linkedIntent.amount
            : 0));
    const currencyRaw =
      options.currency !== undefined
        ? options.currency
        : (existing?.currency ?? linkedIntent?.currency ?? "BDT");
    const currency =
      typeof currencyRaw === "string" ? currencyRaw.toLowerCase() : null;
    const metadata = options.metadata ?? existing?.metadata ?? {};

    const eventBody = {
      id: eventId,
      object: "event",
      api_version: "2026-11-18.endive",
      created,
      type: options.type,
      data: {
        object: {
          id: options.refundId,
          object: "refund",
          payment_intent: paymentIntentId,
          amount,
          currency,
          status: options.status,
          failure_reason: options.failureReason ?? undefined,
          metadata,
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
    currency?: string;
    metadata?: Record<string, string>;
    failureCode?: string | null;
    failureMessage?: string;
    /** Stripe charge ID to stamp on the failed attempt. */
    failureChargeId?: string | null;
    /** Stripe request log URL to stamp on the failed attempt. */
    failureRequestLogUrl?: string | null;
    /** Stripe payment method ID to stamp on the failed attempt. */
    failurePaymentMethodId?: string | null;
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
      const chargeId = options.failureChargeId ?? null;
      const requestLogUrl = options.failureRequestLogUrl ?? null;
      const paymentMethodId = options.failurePaymentMethodId ?? null;
      lastPaymentError = {
        decline_code: code,
        code,
        message,
        ...(chargeId ? { charge: chargeId } : {}),
        ...(requestLogUrl ? { request_log_url: requestLogUrl } : {}),
        ...(paymentMethodId ? { payment_method: paymentMethodId } : {}),
      };
      if (existing) {
        this.setIntentState(existing.id, {
          status: "requires_payment_method",
          lastPaymentError: {
            code,
            message,
            chargeId,
            fingerprint: toFailureFingerprint({
              chargeId,
              requestLogUrl,
              paymentMethodId,
              code,
            }),
          },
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
        currency: obj.currency.trim().toUpperCase(),
        metadata,
        lastPaymentError: err
          ? (() => {
              const code = err.decline_code ?? err.code ?? null;
              const chargeId =
                typeof err.charge === "string" ? err.charge : null;
              const requestLogUrl =
                typeof err.request_log_url === "string"
                  ? err.request_log_url
                  : null;
              const paymentMethodId =
                typeof err.payment_method === "string"
                  ? err.payment_method
                  : (err.payment_method?.id ?? null);
              return {
                code,
                message: err.message ?? "Your card could not be charged",
                chargeId,
                fingerprint: toFailureFingerprint({
                  chargeId,
                  requestLogUrl,
                  paymentMethodId,
                  code: code ?? "unknown",
                }),
              };
            })()
          : null,
      };
    }

    let refund: RefundSnapshot | null = null;
    if (
      event.type === "refund.updated" ||
      event.type === "refund.failed" ||
      event.type === "charge.refund.updated"
    ) {
      const obj = event.data.object;
      const rawStatus = obj.status;
      const status: CheckoutGatewayRefundStatus =
        rawStatus === "succeeded" ||
        rawStatus === "pending" ||
        rawStatus === "requires_action" ||
        rawStatus === "failed" ||
        rawStatus === "canceled"
          ? rawStatus
          : "pending";
      const metadata: Record<string, string> = {};
      if (obj.metadata) {
        for (const [key, value] of Object.entries(obj.metadata)) {
          if (typeof value === "string") {
            metadata[key] = value;
          }
        }
      }
      refund = {
        id: obj.id,
        paymentIntentId:
          typeof obj.payment_intent === "string"
            ? obj.payment_intent
            : (obj.payment_intent?.id ?? null),
        amount:
          typeof obj.amount === "number" && Number.isInteger(obj.amount)
            ? obj.amount
            : null,
        currency:
          typeof obj.currency === "string" && obj.currency.trim().length > 0
            ? obj.currency.trim().toUpperCase()
            : null,
        status,
        failureReason: obj.failure_reason ?? null,
        metadata,
      };
    }

    return {
      id: event.id,
      type: event.type,
      createdAt: new Date(event.created * 1000),
      paymentIntent,
      refund,
    };
  }
}
