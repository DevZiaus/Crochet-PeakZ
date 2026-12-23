import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  PaymentAmountTooSmallError,
  PaymentProviderError,
  WebhookSignatureError,
} from "../../application/checkout/errors.js";
import {
  PINNED_STRIPE_API_VERSION,
  StripePaymentGateway,
} from "./stripe-gateway.js";

const TEST_WEBHOOK_SECRET = "whsec_unit_test_stripe_gateway_secret";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function makeStubGateway(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { gateway: StripePaymentGateway; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const stubFetch: typeof fetch = async (input, init) => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.toString();
    } else {
      url = input.url;
    }
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    const recorded: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers,
      body,
    };
    requests.push(recorded);
    return handler(recorded);
  };

  const gateway = new StripePaymentGateway(
    "sk_test_unit_000000000000000000000000",
    TEST_WEBHOOK_SECRET,
    {
      httpClient: Stripe.createFetchHttpClient(stubFetch),
      maxNetworkRetries: 0,
    },
  );
  return { gateway, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildSignedEvent(
  stripe: Stripe,
  body: Record<string, unknown>,
): { rawBody: Buffer; signature: string } {
  const payload = JSON.stringify(body);
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: TEST_WEBHOOK_SECRET,
  });
  return { rawBody: Buffer.from(payload, "utf8"), signature };
}

describe("StripePaymentGateway", () => {
  const stripe = new Stripe("sk_test_unit_000000000000000000000000");
  const gateway = new StripePaymentGateway(
    "sk_test_unit_000000000000000000000000",
    TEST_WEBHOOK_SECRET,
  );

  it("preserves explicit BDT and USD currencies and does not coerce unknown currencies like EUR to BDT", () => {
    for (const [wireCurrency, expectedCurrency] of [
      ["usd", "USD"],
      ["bdt", "BDT"],
      ["eur", "EUR"],
    ] as const) {
      const { rawBody, signature } = buildSignedEvent(stripe, {
        id: `evt_currency_${wireCurrency}`,
        object: "event",
        api_version: "2026-11-18.endive",
        created: 1_764_583_200,
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: `pi_currency_${wireCurrency}`,
            object: "payment_intent",
            amount: 167000,
            amount_received: 167000,
            currency: wireCurrency,
            status: "succeeded",
            client_secret: null,
            metadata: { orderId: "order-1" },
            last_payment_error: null,
          },
        },
      });

      const verified = gateway.verifyWebhookEvent(rawBody, signature);
      expect(verified.paymentIntent?.currency).toBe(expectedCurrency);
    }
  });

  it("parses refund.updated, refund.failed, and charge.refund.updated webhooks without assuming unknown statuses succeeded", () => {
    const updatedEvent = buildSignedEvent(stripe, {
      id: "evt_refund_updated_1",
      object: "event",
      api_version: "2026-11-18.endive",
      created: 1_764_583_260,
      type: "refund.updated",
      data: {
        object: {
          id: "re_test_1",
          object: "refund",
          payment_intent: "pi_test_1",
          amount: 167000,
          currency: "bdt",
          status: "succeeded",
          metadata: {
            checkoutRefundSource: "late_success_auto",
            orderId: "ord-1",
          },
        },
      },
    });
    const verifiedUpdated = gateway.verifyWebhookEvent(
      updatedEvent.rawBody,
      updatedEvent.signature,
    );
    expect(verifiedUpdated.refund).toEqual({
      id: "re_test_1",
      paymentIntentId: "pi_test_1",
      amount: 167000,
      currency: "BDT",
      status: "succeeded",
      failureReason: null,
      metadata: {
        checkoutRefundSource: "late_success_auto",
        orderId: "ord-1",
      },
    });

    const failedEvent = buildSignedEvent(stripe, {
      id: "evt_refund_failed_1",
      object: "event",
      api_version: "2026-11-18.endive",
      created: 1_764_583_320,
      type: "refund.failed",
      data: {
        object: {
          id: "re_test_2",
          object: "refund",
          payment_intent: { id: "pi_test_2" },
          amount: 2400,
          currency: "usd",
          status: "failed",
          failure_reason: "expired_or_canceled_card",
          metadata: {},
        },
      },
    });
    const verifiedFailed = gateway.verifyWebhookEvent(
      failedEvent.rawBody,
      failedEvent.signature,
    );
    expect(verifiedFailed.refund).toEqual({
      id: "re_test_2",
      paymentIntentId: "pi_test_2",
      amount: 2400,
      currency: "USD",
      status: "failed",
      failureReason: "expired_or_canceled_card",
      metadata: {},
    });

    const unknownStatusEvent = buildSignedEvent(stripe, {
      id: "evt_refund_unknown_1",
      object: "event",
      api_version: "2026-11-18.endive",
      created: 1_764_583_380,
      type: "charge.refund.updated",
      data: {
        object: {
          id: "re_test_3",
          object: "refund",
          payment_intent: "pi_test_3",
          status: null,
          metadata: {},
        },
      },
    });
    const verifiedUnknown = gateway.verifyWebhookEvent(
      unknownStatusEvent.rawBody,
      unknownStatusEvent.signature,
    );
    expect(verifiedUnknown.refund).toEqual({
      id: "re_test_3",
      paymentIntentId: "pi_test_3",
      amount: null,
      currency: null,
      status: "pending",
      failureReason: null,
      metadata: {},
    });
  });

  it("rejects invalid webhook signatures with WebhookSignatureError", () => {
    expect(() =>
      gateway.verifyWebhookEvent(
        Buffer.from('{"id":"evt_bad"}', "utf8"),
        "t=1,v1=invalid",
      ),
    ).toThrow(WebhookSignatureError);
  });

  it("sends lowercase currency, allowed payment methods, metadata, and idempotency key in createPaymentIntent", async () => {
    const { gateway: stubGateway, requests } = makeStubGateway(() =>
      jsonResponse({
        id: "pi_created_1",
        object: "payment_intent",
        client_secret: "pi_created_1_secret_abc",
        status: "requires_payment_method",
        amount: 2400,
        amount_received: 0,
        currency: "usd",
        metadata: {
          orderId: "ord-1",
          orderNumber: "CP-261207-0001",
          userId: "user-1",
        },
        last_payment_error: null,
      }),
    );

    const snapshot = await stubGateway.createPaymentIntent({
      amountMinor: 2400,
      currency: "USD",
      paymentMethodTypes: ["card", "link"],
      receiptEmail: "amina@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261207-0001",
        userId: "user-1",
      },
      idempotencyKey: "order:ord-1:pi:1",
    });

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toContain("/v1/payment_intents");
    expect(req?.headers.get("idempotency-key")).toBe("order:ord-1:pi:1");
    expect(req?.headers.get("stripe-version")).toBe(PINNED_STRIPE_API_VERSION);

    const form = new URLSearchParams(req?.body ?? "");
    expect(form.get("amount")).toBe("2400");
    expect(form.get("currency")).toBe("usd");
    expect(form.get("allowed_payment_method_types[0]")).toBe("card");
    expect(form.get("allowed_payment_method_types[1]")).toBe("link");
    expect(form.get("receipt_email")).toBe("amina@example.com");
    expect(form.get("metadata[orderId]")).toBe("ord-1");
    expect(form.get("metadata[orderNumber]")).toBe("CP-261207-0001");
    expect(form.get("metadata[userId]")).toBe("user-1");

    expect(snapshot).toEqual({
      id: "pi_created_1",
      clientSecret: "pi_created_1_secret_abc",
      status: "requires_payment_method",
      amount: 2400,
      amountReceived: 0,
      currency: "USD",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261207-0001",
        userId: "user-1",
      },
      lastPaymentError: null,
    });
  });

  it("maps Stripe amount_too_small to PaymentAmountTooSmallError and other errors to PaymentProviderError", async () => {
    const { gateway: smallGateway } = makeStubGateway(() =>
      jsonResponse(
        {
          error: {
            type: "invalid_request_error",
            code: "amount_too_small",
            message: "Amount must be at least $0.50 usd",
          },
        },
        400,
      ),
    );

    await expect(
      smallGateway.createPaymentIntent({
        amountMinor: 10,
        currency: "USD",
        paymentMethodTypes: ["card", "link"],
        receiptEmail: "amina@example.com",
        metadata: {
          orderId: "ord-small",
          orderNumber: "CP-261207-0002",
          userId: "user-1",
        },
        idempotencyKey: "order:ord-small:pi:1",
      }),
    ).rejects.toThrow(PaymentAmountTooSmallError);

    const { gateway: invalidParamGateway } = makeStubGateway(() =>
      jsonResponse(
        {
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid_empty",
            message: "Invalid currency",
          },
        },
        400,
      ),
    );

    await expect(
      invalidParamGateway.createPaymentIntent({
        amountMinor: 2400,
        currency: "USD",
        paymentMethodTypes: ["card", "link"],
        receiptEmail: "amina@example.com",
        metadata: {
          orderId: "ord-err",
          orderNumber: "CP-261207-0003",
          userId: "user-1",
        },
        idempotencyKey: "order:ord-err:pi:1",
      }),
    ).rejects.toThrow(PaymentProviderError);

    const { gateway: upstreamErrorGateway } = makeStubGateway(() =>
      jsonResponse(
        {
          error: {
            type: "api_error",
            message: "Internal Stripe error",
          },
        },
        500,
      ),
    );

    await expect(
      upstreamErrorGateway.createPaymentIntent({
        amountMinor: 2400,
        currency: "USD",
        paymentMethodTypes: ["card", "link"],
        receiptEmail: "amina@example.com",
        metadata: {
          orderId: "ord-500",
          orderNumber: "CP-261207-0004",
          userId: "user-1",
        },
        idempotencyKey: "order:ord-500:pi:1",
      }),
    ).rejects.toThrow(PaymentProviderError);
  });

  it("falls back to retrievePaymentIntent on payment_intent_unexpected_state during cancel and wraps other cancel errors", async () => {
    const { gateway: unexpectedStateGateway, requests } = makeStubGateway(
      (req) => {
        if (req.method === "POST" && req.url.endsWith("/pi_done_1/cancel")) {
          return jsonResponse(
            {
              error: {
                type: "invalid_request_error",
                code: "payment_intent_unexpected_state",
                message:
                  "You cannot cancel this PaymentIntent because it has a status of succeeded.",
              },
            },
            400,
          );
        }
        return jsonResponse({
          id: "pi_done_1",
          object: "payment_intent",
          client_secret: null,
          status: "succeeded",
          amount: 197000,
          amount_received: 197000,
          currency: "bdt",
          metadata: { orderId: "ord-done" },
          last_payment_error: null,
        });
      },
    );

    const recovered =
      await unexpectedStateGateway.cancelPaymentIntent("pi_done_1");
    expect(recovered.status).toBe("succeeded");
    expect(recovered.currency).toBe("BDT");
    expect(
      requests.map((r) => `${r.method} ${new URL(r.url).pathname}`),
    ).toEqual([
      "POST /v1/payment_intents/pi_done_1/cancel",
      "GET /v1/payment_intents/pi_done_1",
    ]);

    const { gateway: failingCancelGateway } = makeStubGateway(() =>
      jsonResponse(
        { error: { type: "api_error", message: "Upstream unavailable" } },
        503,
      ),
    );
    await expect(
      failingCancelGateway.cancelPaymentIntent("pi_fail_1"),
    ).rejects.toThrow(PaymentProviderError);
  });

  it("skips the nested fallback retrieve on unexpected state cancel errors while shutdown drains", async () => {
    const { gateway, requests } = makeStubGateway((req) => {
      if (req.method === "POST" && req.url.endsWith("/pi_stopping_1/cancel")) {
        return jsonResponse(
          {
            error: {
              type: "invalid_request_error",
              code: "payment_intent_unexpected_state",
              message: "PaymentIntent has already been canceled.",
            },
          },
          400,
        );
      }
      return jsonResponse({
        id: "pi_stopping_1",
        object: "payment_intent",
        client_secret: null,
        status: "canceled",
        amount: 197000,
        amount_received: 0,
        currency: "bdt",
        metadata: { orderId: "ord-stopping" },
        last_payment_error: null,
      });
    });

    await expect(
      gateway.cancelPaymentIntent("pi_stopping_1", {
        shouldStop: () => true,
      }),
    ).rejects.toThrow(PaymentProviderError);
    expect(
      requests.map((r) => `${r.method} ${new URL(r.url).pathname}`),
    ).toEqual(["POST /v1/payment_intents/pi_stopping_1/cancel"]);
  });

  it("passes payment_intent and idempotency key to refundPaymentIntent, retrieves refunds/intents, and maps errors", async () => {
    const { gateway: stubGateway, requests } = makeStubGateway((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/refunds")) {
        return jsonResponse({
          id: "re_live_1",
          object: "refund",
          payment_intent: "pi_refund_1",
          amount: 167000,
          currency: "bdt",
          status: "pending",
          failure_reason: null,
          metadata: {
            checkoutRefundSource: "late_success_auto",
            orderId: "ord-ref-1",
          },
        });
      }
      if (req.method === "GET" && req.url.endsWith("/v1/refunds/re_live_1")) {
        return jsonResponse({
          id: "re_live_1",
          object: "refund",
          payment_intent: "pi_refund_1",
          amount: 167000,
          currency: "bdt",
          status: "failed",
          failure_reason: "expired_or_canceled_card",
          metadata: {
            checkoutRefundSource: "late_success_auto",
            orderId: "ord-ref-1",
          },
        });
      }
      return jsonResponse({
        id: "pi_declined_1",
        object: "payment_intent",
        client_secret: "pi_declined_1_secret",
        status: "requires_payment_method",
        amount: 197000,
        amount_received: 0,
        currency: "bdt",
        metadata: { orderId: "ord-declined" },
        last_payment_error: {
          code: "card_declined",
          decline_code: "insufficient_funds",
          message: "Your card has insufficient funds.",
        },
      });
    });

    const createdRefund = await stubGateway.refundPaymentIntent(
      "pi_refund_1",
      "refund:pi_refund_1",
      {
        checkoutRefundSource: "late_success_auto",
        orderId: "ord-ref-1",
      },
    );
    expect(createdRefund).toEqual({
      id: "re_live_1",
      paymentIntentId: "pi_refund_1",
      amount: 167000,
      currency: "BDT",
      status: "pending",
      failureReason: null,
      metadata: {
        checkoutRefundSource: "late_success_auto",
        orderId: "ord-ref-1",
      },
    });
    expect(requests[0]?.headers.get("idempotency-key")).toBe(
      "refund:pi_refund_1",
    );
    const refundForm = new URLSearchParams(requests[0]?.body ?? "");
    expect(refundForm.get("payment_intent")).toBe("pi_refund_1");
    expect(refundForm.get("metadata[checkoutRefundSource]")).toBe(
      "late_success_auto",
    );
    expect(refundForm.get("metadata[orderId]")).toBe("ord-ref-1");

    const retrievedRefund = await stubGateway.retrieveRefund("re_live_1");
    expect(retrievedRefund).toEqual({
      id: "re_live_1",
      paymentIntentId: "pi_refund_1",
      amount: 167000,
      currency: "BDT",
      status: "failed",
      failureReason: "expired_or_canceled_card",
      metadata: {
        checkoutRefundSource: "late_success_auto",
        orderId: "ord-ref-1",
      },
    });

    const retrievedIntent =
      await stubGateway.retrievePaymentIntent("pi_declined_1");
    expect(retrievedIntent.lastPaymentError).toEqual({
      code: "insufficient_funds",
      message: "Your card has insufficient funds.",
      chargeId: null,
      fingerprint: null,
    });

    const { gateway: errorGateway } = makeStubGateway(() =>
      Promise.reject(new Error("socket hang up")),
    );
    await expect(
      errorGateway.refundPaymentIntent("pi_err", "refund:pi_err"),
    ).rejects.toThrow(PaymentProviderError);
    await expect(errorGateway.retrieveRefund("re_err")).rejects.toThrow(
      PaymentProviderError,
    );
    await expect(errorGateway.retrievePaymentIntent("pi_err")).rejects.toThrow(
      PaymentProviderError,
    );
  });

  it("fingerprints declines only from per attempt identity and ignores payment method plus code", async () => {
    const { gateway: fingerprintGateway } = makeStubGateway((req) => {
      const failure = {
        code: "card_declined",
        decline_code: "insufficient_funds",
        message: "Your card has insufficient funds.",
        payment_method: "pm_saved_1",
      };
      if (req.url.endsWith("/pi_fp_charge")) {
        return jsonResponse({
          id: "pi_fp_charge",
          object: "payment_intent",
          client_secret: null,
          status: "requires_payment_method",
          amount: 197000,
          amount_received: 0,
          currency: "bdt",
          metadata: {},
          last_payment_error: { ...failure, charge: "ch_unique_1" },
        });
      }
      if (req.url.endsWith("/pi_fp_request")) {
        return jsonResponse({
          id: "pi_fp_request",
          object: "payment_intent",
          client_secret: null,
          status: "requires_payment_method",
          amount: 197000,
          amount_received: 0,
          currency: "bdt",
          metadata: {},
          last_payment_error: {
            ...failure,
            request_log_url:
              "https://dashboard.stripe.com/payments/pi_fp_request/events",
          },
        });
      }
      return jsonResponse({
        id: "pi_fp_method",
        object: "payment_intent",
        client_secret: null,
        status: "requires_payment_method",
        amount: 197000,
        amount_received: 0,
        currency: "bdt",
        metadata: {},
        last_payment_error: failure,
      });
    });

    const chargeIntent =
      await fingerprintGateway.retrievePaymentIntent("pi_fp_charge");
    expect(chargeIntent.lastPaymentError?.fingerprint).toBe(
      "charge:ch_unique_1",
    );

    const requestIntent =
      await fingerprintGateway.retrievePaymentIntent("pi_fp_request");
    expect(requestIntent.lastPaymentError?.fingerprint).toBe(
      "request:https://dashboard.stripe.com/payments/pi_fp_request/events",
    );

    const methodIntent =
      await fingerprintGateway.retrievePaymentIntent("pi_fp_method");
    expect(methodIntent.lastPaymentError?.fingerprint).toBeNull();
  });
});
