import { describe, expect, it, vi } from "vitest";
import { FakeStripeGateway } from "../../test-support/fake-stripe-gateway.js";
import { PaymentProviderError } from "./errors.js";
import { expireSingleOrder, expireStaleOrdersBatch } from "./expire-orders.js";
import { getCheckoutOrderStatus } from "./get-checkout-order-status.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import type {
  CheckoutRepository,
  OrderRecord,
  PaymentRecord,
} from "./ports.js";

const BASE_TIME = new Date("2026-12-14T10:00:00.000Z");

/** Shape of a recorded payment failure call captured by the test harness. */
type RecordedFailureCall = Parameters<
  CheckoutRepository["recordPaymentFailure"]
>[0];

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: "ord-1",
    orderNumber: "CP-261214-0001",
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
      fullName: "Amina Rahman",
      phone: "+8801711000000",
      streetAddress: "12 Rose Lane",
      city: "Dhaka",
      stateDivision: "Dhaka",
      postalCode: "1205",
      countryCode: "BD",
      countryName: "Bangladesh",
    },
    billingAddress: {
      fullName: "Amina Rahman",
      phone: "+8801711000000",
      streetAddress: "12 Rose Lane",
      city: "Dhaka",
      stateDivision: "Dhaka",
      postalCode: "1205",
      countryCode: "BD",
      countryName: "Bangladesh",
    },
    digitalOnly: false,
    notes: null,
    expiresAt: new Date(BASE_TIME.getTime() + 30 * 60 * 1000),
    checkoutFingerprint: "fingerprint",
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
    items: [],
    payments: [],
    statusEvents: [],
    ...overrides,
  };
}

function makePayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: "pay-1",
    orderId: "ord-1",
    providerReference: "pi_retry_1",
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

interface HarnessOptions {
  order?: OrderRecord;
  expiredOrderIds?: string[];
  gateway?: FakeStripeGateway;
}

function makeHarness(options: HarnessOptions = {}): {
  deps: CheckoutUseCaseDependencies;
  gateway: FakeStripeGateway;
  failureCalls: RecordedFailureCall[];
  expiredOrderIdsSeen: string[];
} {
  const gateway = options.gateway ?? new FakeStripeGateway();
  const failureCalls: RecordedFailureCall[] = [];
  const expiredOrderIdsSeen: string[] = [];
  const order = options.order ?? makeOrder();

  const checkout: CheckoutRepository = {
    findCustomerProfile: () => Promise.resolve(null),
    getCustomerContext: () =>
      Promise.resolve({ user: null, latestShippingAddress: null }),
    loadReadContext: () => Promise.reject(new Error("not used")),
    findPendingOrderByUserId: () => Promise.resolve(null),
    findOrderByNumber: () => Promise.resolve(order),
    findOrderByNumberWithoutEvents: () => Promise.resolve(order),
    findOrderById: () => Promise.resolve(order),
    findOrderByIdWithEvents: () => Promise.resolve(order),
    listRecentOrdersByUser: () => Promise.resolve([]),
    findOrderByProviderReferenceOrId: () => Promise.resolve(order),
    findOrderByRefundIdOrProviderReference: () => Promise.resolve(null),
    withLockedCustomerCart: () => Promise.reject(new Error("not used")),
    recordPaymentAttemptIfOrderPending: () =>
      Promise.reject(new Error("not used")),
    markOrderAndPaymentReused: () => Promise.reject(new Error("not used")),
    markPaymentCancelled: () => Promise.resolve(),
    recordPaymentFailure: (input) => {
      failureCalls.push(input);
      return Promise.resolve(true);
    },
    cancelPendingOrderAndReleaseStock: () => Promise.resolve(true),
    cancelPendingOrderForPaymentMismatch: () => Promise.resolve(true),
    deferPendingOrderExpiry: () => Promise.resolve(),
    recordExpiryAttemptFailure: () => Promise.resolve(),
    confirmOrderPayment: () =>
      Promise.resolve({ outcome: "NOOP", order: makeOrder() }),
    recordLateSuccessRefundState: () =>
      Promise.resolve({ applied: false, order: makeOrder() }),
    findExpiredPendingOrderIds: (_now, limit) => {
      const ids = (options.expiredOrderIds ?? []).slice(0, limit);
      expiredOrderIdsSeen.push(...ids);
      return Promise.resolve(ids);
    },
    claimWebhookEvent: () => Promise.resolve({ status: "ALREADY_PROCESSED" }),
    markWebhookEventProcessed: () => Promise.resolve(),
    lowerCartItemQuantitiesSilently: () => Promise.resolve(),
  };

  const deps: CheckoutUseCaseDependencies = {
    checkout,
    gateway,
    imageUrls: { resolve: (publicId) => `https://cdn.example.com/${publicId}` },
    clock: { now: () => BASE_TIME },
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };

  return { deps, gateway, failureCalls, expiredOrderIdsSeen };
}

describe("getCheckoutOrderStatus reconcile", () => {
  /**
   * Builds a harness where the only payment points at a freshly created fake
   * PaymentIntent, so the reconcile branch can retrieve it by reference.
   */
  async function reconcileHarness(
    payment: Partial<PaymentRecord>,
  ): Promise<ReturnType<typeof makeHarness> & { intentId: string }> {
    const gateway = new FakeStripeGateway();
    const intent = await gateway.createPaymentIntent({
      amountMinor: 197000,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "nadia@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261214-0001",
        userId: "user-1",
      },
      idempotencyKey: "key-1",
    });
    const record = makePayment({
      providerReference: intent.id,
      ...payment,
    });
    const harness = makeHarness({
      order: makeOrder({ payments: [record] }),
      gateway,
    });
    return { ...harness, intentId: intent.id };
  }

  it("does not reapply a decline that a retry already cleared", async () => {
    const { deps, gateway, failureCalls, intentId } = await reconcileHarness({
      status: "PENDING",
      failureCode: null,
      failureMessage: null,
      lastStripeEventCreatedAt: BASE_TIME,
      failureFingerprint: "charge:ch_old",
    });
    gateway.setIntentState(intentId, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "insufficient_funds",
        message: "Your card has insufficient funds.",
        chargeId: "ch_old",
        fingerprint: "charge:ch_old",
      },
    });

    const dto = await getCheckoutOrderStatus(deps, "user-1", "CP-261214-0001");

    expect(failureCalls).toHaveLength(0);
    expect(dto.lastPaymentFailure).toBeNull();
  });

  it("records a genuinely new decline that has not been seen yet", async () => {
    const { deps, gateway, failureCalls, intentId } = await reconcileHarness({
      status: "PENDING",
      failureCode: null,
      failureMessage: null,
      lastStripeEventCreatedAt: null,
      failureFingerprint: null,
    });
    gateway.setIntentState(intentId, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "card_declined",
        message: "Your card was declined.",
        chargeId: "ch_new",
        fingerprint: "charge:ch_new",
      },
    });

    await getCheckoutOrderStatus(deps, "user-1", "CP-261214-0001");

    expect(failureCalls).toHaveLength(1);
    expect(failureCalls[0]).toMatchObject({
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
      failureFingerprint: "charge:ch_new",
      now: BASE_TIME,
    });
  });

  it("records a decline without an attempt fingerprint after a retry cleared the old one", async () => {
    const { deps, gateway, failureCalls, intentId } = await reconcileHarness({
      status: "PENDING",
      failureCode: null,
      failureMessage: null,
      lastStripeEventCreatedAt: BASE_TIME,
      failureFingerprint: null,
    });
    gateway.setIntentState(intentId, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "card_declined",
        message: "Your card was declined.",
        chargeId: null,
        fingerprint: null,
      },
    });

    await getCheckoutOrderStatus(deps, "user-1", "CP-261214-0001");

    expect(failureCalls).toHaveLength(1);
    expect(failureCalls[0]).toMatchObject({
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
      failureFingerprint: null,
    });
  });

  it("records a fresh decline after a retry cleared the old one", async () => {
    const { deps, gateway, failureCalls, intentId } = await reconcileHarness({
      status: "PENDING",
      failureCode: null,
      failureMessage: null,
      lastStripeEventCreatedAt: BASE_TIME,
      failureFingerprint: "charge:ch_old",
    });
    gateway.setIntentState(intentId, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "card_declined",
        message: "Your card was declined.",
        chargeId: "ch_new",
        fingerprint: "charge:ch_new",
      },
    });

    await getCheckoutOrderStatus(deps, "user-1", "CP-261214-0001");

    expect(failureCalls).toHaveLength(1);
    expect(failureCalls[0]).toMatchObject({
      failureCode: "card_declined",
      failureFingerprint: "charge:ch_new",
    });
  });

  it("does not duplicate a decline that is already stored as FAILED", async () => {
    const { deps, gateway, failureCalls, intentId } = await reconcileHarness({
      status: "FAILED",
      failureCode: "insufficient_funds",
      failureMessage: "Your card has insufficient funds.",
      lastStripeEventCreatedAt: BASE_TIME,
      failureFingerprint: "charge:ch_old",
    });
    gateway.setIntentState(intentId, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "insufficient_funds",
        message: "Your card has insufficient funds.",
        chargeId: "ch_old",
        fingerprint: "charge:ch_old",
      },
    });

    await getCheckoutOrderStatus(deps, "user-1", "CP-261214-0001");

    expect(failureCalls).toHaveLength(0);
  });
});

describe("expireStaleOrdersBatch shutdown drain", () => {
  it("stops between orders once shouldStop reports a shutdown", async () => {
    const ids = ["ord-1", "ord-2", "ord-3", "ord-4"];
    const { deps } = makeHarness({ expiredOrderIds: ids });
    let seen = 0;

    const result = await expireStaleOrdersBatch(deps, undefined, () => {
      const stop = seen >= 2;
      seen += 1;
      return stop;
    });

    expect(result.checked).toBe(2);
  });

  it("processes the whole batch when shouldStop never fires", async () => {
    const ids = ["ord-1", "ord-2", "ord-3"];
    const { deps } = makeHarness({ expiredOrderIds: ids });

    const result = await expireStaleOrdersBatch(deps, undefined, () => false);

    expect(result.checked).toBe(3);
  });
});

describe("expireSingleOrder shutdown drain", () => {
  it("stops before the next Stripe call once shouldStop reports a shutdown", async () => {
    const gateway = new FakeStripeGateway();
    const intent = await gateway.createPaymentIntent({
      amountMinor: 197000,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "nadia@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261214-0001",
        userId: "user-1",
      },
      idempotencyKey: "key-expiry-stop",
    });
    const order = makeOrder({
      expiresAt: new Date(BASE_TIME.getTime() - 60_000),
      payments: [makePayment({ providerReference: intent.id })],
    });
    const { deps } = makeHarness({ order, gateway });
    const originalRetrieve = gateway.retrievePaymentIntent.bind(gateway);
    let stop = false;
    const retrieveSpy = vi
      .spyOn(gateway, "retrievePaymentIntent")
      .mockImplementation(async (reference) => {
        const snapshot = await originalRetrieve(reference);
        stop = true;
        return snapshot;
      });
    const cancelSpy = vi.spyOn(gateway, "cancelPaymentIntent");

    const outcome = await expireSingleOrder(deps, order.id, () => stop);

    expect(outcome).toBe("SKIPPED");
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("leaves the order for the next sweep when shutdown starts during Stripe cancel", async () => {
    const gateway = new FakeStripeGateway();
    const intent = await gateway.createPaymentIntent({
      amountMinor: 197000,
      currency: "BDT",
      paymentMethodTypes: ["card"],
      receiptEmail: "nadia@example.com",
      metadata: {
        orderId: "ord-1",
        orderNumber: "CP-261214-0001",
        userId: "user-1",
      },
      idempotencyKey: "key-expiry-cancel-stop",
    });
    const order = makeOrder({
      expiresAt: new Date(BASE_TIME.getTime() - 60_000),
      payments: [makePayment({ providerReference: intent.id })],
    });
    const { deps } = makeHarness({ order, gateway });
    let stop = false;
    const cancelSpy = vi
      .spyOn(gateway, "cancelPaymentIntent")
      .mockImplementation(() => {
        stop = true;
        return Promise.reject(new PaymentProviderError());
      });

    const outcome = await expireSingleOrder(deps, order.id, () => stop);

    expect(outcome).toBe("SKIPPED");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const [cancelReference, cancelOptions] = cancelSpy.mock.calls[0] ?? [];
    expect(cancelReference).toBe(intent.id);
    expect(cancelOptions?.shouldStop?.()).toBe(true);
  });
});
