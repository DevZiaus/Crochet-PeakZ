import { describe, expect, it, vi } from "vitest";
import type { CreateCheckoutOrderInput } from "@crochet-peakz/shared";
import { computeCheckoutFingerprint } from "../../domain/checkout/index.js";
import { FakeStripeGateway } from "../../test-support/fake-stripe-gateway.js";
import { createCheckoutOrder } from "./create-checkout-order.js";
import {
  CheckoutApplicationError,
  InsufficientStockRollbackError,
} from "./errors.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import type {
  CheckoutCartContext,
  CheckoutRepository,
  CommitOrderTxResult,
  OrderRecord,
  PaymentRecord,
  RecordPaymentAttemptIfPendingResult,
  ReusePendingOrderResult,
} from "./ports.js";

const BASE_TIME = new Date("2026-12-07T10:00:00.000Z");

const VALID_INPUT: CreateCheckoutOrderInput = {
  currency: "BDT",
  shippingAddress: {
    fullName: "Amina Rahman",
    phone: "+8801711000000",
    streetAddress: "12 Rose Lane",
    city: "Dhaka",
    stateDivision: "Dhaka",
    postalCode: "1205",
    countryCode: "BD",
  },
  notes: null,
  expectedTotal: 1970,
};

function makeCartContext(
  activePendingOrder: OrderRecord | null = null,
): CheckoutCartContext {
  return {
    cartId: "cart-1",
    cartUpdatedAt: BASE_TIME,
    cartLines: [
      {
        productId: "prod-1",
        variantId: "var-1",
        quantity: 1,
        addedAt: BASE_TIME,
      },
    ],
    catalog: {
      productsById: new Map([
        [
          "prod-1",
          {
            id: "prod-1",
            slug: "sunflower-bear",
            title: "Sunflower Amigurumi Bear",
            productType: "STANDARD",
            priceBdt: 1800,
            priceUsd: 22,
            isActive: true,
            deletedAt: null,
            images: [],
          },
        ],
      ]),
      variantsById: new Map([
        [
          "var-1",
          {
            id: "var-1",
            productId: "prod-1",
            colorName: "Yellow",
            sizeLabel: null,
            yarnType: null,
            stockQuantity: 5,
            additionalPriceBdt: 0,
            additionalPriceUsd: 0,
          },
        ],
      ]),
    },
    activePendingOrder,
    shippingZones: [
      {
        id: "zone-bd",
        name: "Domestic BD",
        countries: ["BD"],
        baseRateBdt: 170,
        baseRateUsd: 2,
        isActive: true,
        createdAt: BASE_TIME,
      },
    ],
  };
}

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  const fingerprint = computeCheckoutFingerprint({
    currency: "BDT",
    lines: [{ variantId: "var-1", quantity: 1, unitPriceMinor: 180000 }],
    shippingMinor: 17000,
    address: VALID_INPUT.shippingAddress,
  });

  return {
    id: "ord-1",
    orderNumber: "CP-261207-0001",
    userId: "user-1",
    currency: "BDT",
    subtotalAmount: 1800,
    shippingAmount: 170,
    discountAmount: 0,
    totalAmount: 1970,
    orderStatus: "PENDING_PAYMENT",
    paymentStatus: "UNPAID",
    paymentGateway: "STRIPE",
    transactionId: null,
    shippingAddress: {
      ...VALID_INPUT.shippingAddress,
      countryName: "Bangladesh",
    },
    billingAddress: {
      ...VALID_INPUT.shippingAddress,
      countryName: "Bangladesh",
    },
    digitalOnly: false,
    notes: null,
    expiresAt: new Date(BASE_TIME.getTime() + 30 * 60 * 1000),
    checkoutFingerprint: fingerprint,
    paidAt: null,
    estimatedDeliveryMin: null,
    estimatedDeliveryMax: null,
    cancelledAt: null,
    cancelReason: null,
    courierName: null,
    trackingNumber: null,
    trackingUrl: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    items: [
      {
        id: "item-1",
        productId: "prod-1",
        variantId: "var-1",
        productTitle: "Sunflower Amigurumi Bear",
        productSlug: "sunflower-amigurumi-bear",
        variantDescription: "Default",
        imageKey: null,
        unitPrice: 1800,
        quantity: 1,
        totalPrice: 1800,
        isDigital: false,
        product: null,
      },
    ],
    payments: [],
    statusEvents: [],
    ...overrides,
  };
}

function makePayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: "pay-1",
    orderId: "ord-1",
    providerReference: "pi_existing_1",
    amount: 1970,
    currency: "BDT",
    status: "PENDING",
    failureCode: null,
    failureMessage: null,
    lastStripeEventCreatedAt: null,
    failureFingerprint: null,
    refundId: null,
    refundStatus: null,
    refundFailureReason: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

interface StubCheckoutOverrides {
  activePendingOrder?: OrderRecord | null;
  onLoadReadContext?: (callNumber: number) => Promise<CheckoutCartContext>;
  commitResult?: CommitOrderTxResult | (() => Promise<CommitOrderTxResult>);
  recordPaymentResult?: RecordPaymentAttemptIfPendingResult;
  reuseResult?: ReusePendingOrderResult;
}

function makeDeps(overrides: StubCheckoutOverrides = {}): {
  deps: CheckoutUseCaseDependencies;
  gateway: FakeStripeGateway;
  cancelledPaymentIds: string[];
  getCustomerContextCalls: () => number;
  warnings: Array<{ event: string; fields: Record<string, unknown> }>;
} {
  const gateway = new FakeStripeGateway();
  const cancelledPaymentIds: string[] = [];
  const warnings: Array<{ event: string; fields: Record<string, unknown> }> =
    [];
  let loadReadCount = 0;

  const defaultContext = makeCartContext(overrides.activePendingOrder ?? null);

  const defaultUser = {
    id: "user-1",
    name: "Amina Rahman",
    email: "amina@example.com",
    phone: "+8801711000000",
    emailVerified: true,
  };
  let customerContextCalls = 0;

  const checkout: CheckoutRepository = {
    findCustomerProfile: () => Promise.resolve(defaultUser),
    getCustomerContext: () => {
      customerContextCalls += 1;
      return Promise.resolve({
        user: defaultUser,
        latestShippingAddress: null,
      });
    },
    loadReadContext: async () => {
      loadReadCount += 1;
      if (overrides.onLoadReadContext) {
        return overrides.onLoadReadContext(loadReadCount);
      }
      return defaultContext;
    },
    findPendingOrderByUserId: () =>
      Promise.resolve(overrides.activePendingOrder ?? null),
    findOrderByNumber: () => Promise.resolve(null),
    findOrderByNumberWithoutEvents: () => Promise.resolve(null),
    findOrderById: () => Promise.resolve(overrides.activePendingOrder ?? null),
    findOrderByIdWithEvents: () =>
      Promise.resolve(overrides.activePendingOrder ?? null),
    listRecentOrdersByUser: () => Promise.resolve([]),
    findOrderByProviderReferenceOrId: () => Promise.resolve(null),
    findOrderByRefundIdOrProviderReference: () => Promise.resolve(null),
    withLockedCustomerCart: async (_userId, _now, fn) =>
      fn({
        context: defaultContext,
        createOrReplacePendingOrder: async () => {
          if (typeof overrides.commitResult === "function") {
            return overrides.commitResult();
          }
          if (overrides.commitResult) {
            return overrides.commitResult;
          }
          return { status: "CREATED", order: makeOrder() };
        },
      }),
    recordPaymentAttemptIfOrderPending: () =>
      Promise.resolve(
        overrides.recordPaymentResult ?? {
          outcome: "RECORDED",
          payment: makePayment(),
        },
      ),
    markOrderAndPaymentReused: () =>
      Promise.resolve(overrides.reuseResult ?? { outcome: "REUSED" }),
    markPaymentCancelled: (paymentId) => {
      cancelledPaymentIds.push(paymentId);
      return Promise.resolve();
    },
    recordPaymentFailure: () => Promise.resolve(false),
    cancelPendingOrderAndReleaseStock: () => Promise.resolve(true),
    cancelPendingOrderForPaymentMismatch: () => Promise.resolve(true),
    deferPendingOrderExpiry: () => Promise.resolve(),
    recordExpiryAttemptFailure: () => Promise.resolve(),
    confirmOrderPayment: () =>
      Promise.resolve({ outcome: "NOOP", order: makeOrder() }),
    recordLateSuccessRefundState: () =>
      Promise.resolve({ applied: false, order: makeOrder() }),
    findExpiredPendingOrderIds: () => Promise.resolve([]),
    claimWebhookEvent: () => Promise.resolve({ status: "ALREADY_PROCESSED" }),
    markWebhookEventProcessed: () => Promise.resolve(),
    lowerCartItemQuantitiesSilently: () => Promise.resolve(),
  };

  const deps: CheckoutUseCaseDependencies = {
    checkout,
    gateway,
    imageUrls: {
      resolve: (publicId) => `https://cdn.example.com/${publicId}`,
    },
    clock: { now: () => BASE_TIME },
    logger: {
      info: () => undefined,
      warn: (event, fields) => {
        warnings.push({ event, fields });
      },
      error: () => undefined,
    },
  };

  return {
    deps,
    gateway,
    cancelledPaymentIds,
    getCustomerContextCalls: () => customerContextCalls,
    warnings,
  };
}

describe("createCheckoutOrder error resilience", () => {
  it("returns 409 CHECKOUT_CHANGED with a fresh quote (not 502 PAYMENT_PROVIDER_ERROR) when replacement contention exhausts all retry passes", async () => {
    const { deps } = makeDeps({
      commitResult: { status: "REPLACE_CONFLICT" },
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(appError.details?.quote).toBeDefined();
  });

  it("still returns 409 CHECKOUT_CHANGED without a quote payload when contention exhausts retries and the fallback reload fails", async () => {
    const { deps } = makeDeps({
      onLoadReadContext: (callNumber) => {
        if (callNumber <= 3) {
          return Promise.resolve(makeCartContext());
        }
        return Promise.reject(new Error("transient read failure"));
      },
      commitResult: { status: "REPLACE_CONFLICT" },
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(appError.details).toBeUndefined();
  });

  it("still returns 409 CHECKOUT_CHANGED without masking when reloading a fresh quote fails after an orphaned intent", async () => {
    const orphanedPayment = makePayment({ id: "pay-orphan" });
    const cancelledIntents: string[] = [];
    const { deps, gateway, cancelledPaymentIds } = makeDeps({
      onLoadReadContext: (callNumber) => {
        if (callNumber === 1) {
          return Promise.resolve(makeCartContext());
        }
        return Promise.reject(new Error("transient read failure"));
      },
      recordPaymentResult: {
        outcome: "ORDER_NOT_PENDING",
        cancelReason: "REPLACED",
        payment: orphanedPayment,
      },
    });
    gateway.setCancelInterceptor(async (providerReference, defaultCancel) => {
      cancelledIntents.push(providerReference);
      return defaultCancel();
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(appError.details).toBeUndefined();
    expect(cancelledPaymentIds).toEqual(["pay-orphan"]);
    expect(cancelledIntents).toHaveLength(1);
  });

  it("logs orphaned intent cleanup failures without masking the checkout error", async () => {
    const orphanedPayment = makePayment({ id: "pay-orphan" });
    const { deps, warnings } = makeDeps({
      onLoadReadContext: (callNumber) => {
        if (callNumber === 1) {
          return Promise.resolve(makeCartContext());
        }
        return Promise.reject(new Error("transient read failure"));
      },
      recordPaymentResult: {
        outcome: "ORDER_NOT_PENDING",
        cancelReason: "REPLACED",
        payment: orphanedPayment,
      },
    });
    const cancelSpy = vi
      .spyOn(deps.gateway, "cancelPaymentIntent")
      .mockRejectedValue(new Error("stripe cancel down"));
    const cancelMarkSpy = vi
      .spyOn(deps.checkout, "markPaymentCancelled")
      .mockRejectedValue(new Error("db mark down"));

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelMarkSpy).toHaveBeenCalledWith("pay-orphan");
    const cancelledIntentId = cancelSpy.mock.calls[0]?.[0];
    expect(cancelledIntentId).toEqual(expect.any(String));
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "checkout.orphaned_intent_cancel_failed",
          fields: {
            orderNumber: "CP-261207-0001",
            paymentIntentId: cancelledIntentId,
            error: "stripe cancel down",
          },
        }),
        expect.objectContaining({
          event: "checkout.payment_cancel_mark_failed",
          fields: {
            orderNumber: "CP-261207-0001",
            paymentIntentId: cancelledIntentId,
            paymentId: "pay-orphan",
            error: "db mark down",
          },
        }),
      ]),
    );
  });

  it("still returns 409 CHECKOUT_CHANGED when reloading a fresh quote fails after reuse loses a race", async () => {
    const existingIntentGateway = new FakeStripeGateway();
    const existingIntent = await existingIntentGateway.createPaymentIntent({
      amountMinor: 197000,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "amina@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261207-0001",
        userId: "user-1",
      },
      idempotencyKey: "order:ord-1:pi:1",
    });

    const pendingOrder = makeOrder({
      payments: [makePayment({ providerReference: existingIntent.id })],
    });

    const { deps } = makeDeps({
      activePendingOrder: pendingOrder,
      onLoadReadContext: (callNumber) => {
        if (callNumber === 1) {
          return Promise.resolve(makeCartContext(pendingOrder));
        }
        return Promise.reject(new Error("transient db blip"));
      },
      reuseResult: {
        outcome: "CANCELLED",
        cancelReason: "EXPIRED",
      },
    });
    deps.gateway = existingIntentGateway;

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(appError.details).toBeUndefined();
  });

  it("still returns 409 CHECKOUT_CHANGED when reloading a fresh quote fails after an insufficient stock rollback", async () => {
    const { deps } = makeDeps({
      onLoadReadContext: (callNumber) => {
        if (callNumber === 1) {
          return Promise.resolve(makeCartContext());
        }
        return Promise.reject(new Error("transient db blip"));
      },
      commitResult: () => Promise.reject(new InsufficientStockRollbackError()),
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", VALID_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(appError.details).toBeUndefined();
  });

  it("loads only customer profile during order creation without scanning prefill order history", async () => {
    const { deps, getCustomerContextCalls } = makeDeps();

    const created = await createCheckoutOrder(deps, "user-1", VALID_INPUT);

    expect(created.orderNumber).toBe("CP-261207-0001");
    expect(getCustomerContextCalls()).toBe(0);
  });

  it("keeps the existing PaymentIntent live when a fingerprint-different request is rejected for expectedTotal drift (AC-8, AC-9)", async () => {
    let pendingOrder: OrderRecord | null = null;
    const { deps, gateway } = makeDeps({
      onLoadReadContext: () => Promise.resolve(makeCartContext(pendingOrder)),
    });

    const intent = await gateway.createPaymentIntent({
      amountMinor: 1970,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "amina@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261207-0001",
        userId: "user-1",
      },
      idempotencyKey: "order:ord-1:pi:1",
    });
    pendingOrder = makeOrder({
      checkoutFingerprint: "fingerprint-from-an-older-checkout",
      payments: [makePayment({ providerReference: intent.id })],
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", {
        ...VALID_INPUT,
        expectedTotal: 1770,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("CHECKOUT_CHANGED");
    expect(gateway.getIntent(intent.id)?.status).toBe(
      "requires_payment_method",
    );
  });

  it("answers PAYMENT_IN_PROGRESS before CHECKOUT_CHANGED without cancelling when a fingerprint-different request drifts on an active payment (AC-8, AC-9)", async () => {
    let pendingOrder: OrderRecord | null = null;
    const { deps, gateway } = makeDeps({
      onLoadReadContext: () => Promise.resolve(makeCartContext(pendingOrder)),
    });

    const intent = await gateway.createPaymentIntent({
      amountMinor: 1970,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "amina@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261207-0001",
        userId: "user-1",
      },
      idempotencyKey: "order:ord-1:pi:1",
    });
    gateway.setIntentState(intent.id, { status: "processing" });
    pendingOrder = makeOrder({
      checkoutFingerprint: "fingerprint-from-an-older-checkout",
      payments: [makePayment({ providerReference: intent.id })],
    });

    let caught: unknown;
    try {
      await createCheckoutOrder(deps, "user-1", {
        ...VALID_INPUT,
        expectedTotal: 1770,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CheckoutApplicationError);
    const appError = caught as CheckoutApplicationError;
    expect(appError.statusCode).toBe(409);
    expect(appError.code).toBe("PAYMENT_IN_PROGRESS");
    expect(gateway.getIntent(intent.id)?.status).toBe("processing");
  });
});
