import {
  findCountryByCode,
  type CheckoutOrderCreateResponseDto,
  type CreateCheckoutOrderInput,
  type OrderAddress,
} from "@crochet-peakz/shared";
import {
  computeCheckoutFingerprint,
  computeOrderExpiry,
  paymentMethodTypesForCurrency,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import { confirmPayment } from "./confirm-payment.js";
import {
  CheckoutApplicationError,
  InsufficientStockRollbackError,
  PaymentAmountTooSmallError,
  amountTooSmallError,
  cartNotReadyError,
  checkoutChangedError,
  emailUnverifiedError,
  paymentInProgressError,
  paymentProviderHttpError,
  paymentsDisabledError,
  shippingUnavailableError,
} from "./errors.js";
import { lazilyExpireUserPendingOrder } from "./expire-orders.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import type {
  LoweredCartItemUpdate,
  OrderRecord,
  PaymentIntentSnapshot,
  RecordPaymentAttemptIfPendingResult,
  ReusePendingOrderResult,
} from "./ports.js";
import { buildCheckoutQuote } from "./quote.js";

function buildOrderAddressSnapshot(
  input: CreateCheckoutOrderInput["shippingAddress"],
): OrderAddress {
  const country = findCountryByCode(input.countryCode);
  return {
    ...input,
    countryCode: input.countryCode.toUpperCase(),
    countryName: country?.name ?? input.countryCode.toUpperCase(),
  };
}

function buildOrderFingerprint(
  built: ReturnType<typeof buildCheckoutQuote>,
  input: CreateCheckoutOrderInput,
): string {
  return computeCheckoutFingerprint({
    currency: input.currency,
    lines: built.quote.lines.map((line) => ({
      variantId: line.variantId,
      quantity: line.quantity,
      unitPriceMinor: toMinorUnits(
        input.currency === "BDT"
          ? (line.unitPriceBdt ?? 0)
          : (line.unitPriceUsd ?? 0),
      ),
    })),
    shippingMinor: built.shippingMinor ?? 0,
    address: input.shippingAddress,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function cancelIntentAndLog(
  deps: CheckoutUseCaseDependencies,
  orderNumber: string,
  paymentIntentId: string,
): Promise<void> {
  try {
    await deps.gateway.cancelPaymentIntent(paymentIntentId);
  } catch (error) {
    deps.logger.warn("checkout.orphaned_intent_cancel_failed", {
      orderNumber,
      paymentIntentId,
      error: errorMessage(error),
    });
  }
}

async function markPaymentCancelledAndLog(
  deps: CheckoutUseCaseDependencies,
  orderNumber: string,
  paymentIntentId: string,
  paymentId: string,
): Promise<void> {
  try {
    await deps.checkout.markPaymentCancelled(paymentId);
  } catch (error) {
    deps.logger.warn("checkout.payment_cancel_mark_failed", {
      orderNumber,
      paymentIntentId,
      paymentId,
      error: errorMessage(error),
    });
  }
}

async function createAndRecordIntentForOrder(
  deps: CheckoutUseCaseDependencies,
  order: OrderRecord,
  receiptEmail: string,
  attempt: number,
  cancelOnFailure: boolean,
): Promise<{
  intent: PaymentIntentSnapshot;
  recordResult: RecordPaymentAttemptIfPendingResult;
}> {
  const now = deps.clock.now();
  let intent: PaymentIntentSnapshot;
  try {
    intent = await deps.gateway.createPaymentIntent({
      amountMinor: toMinorUnits(order.totalAmount),
      currency: order.currency,
      paymentMethodTypes: paymentMethodTypesForCurrency(order.currency),
      receiptEmail,
      metadata: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        userId: order.userId,
      },
      idempotencyKey: `order:${order.id}:pi:${attempt}`,
    });
  } catch (error) {
    if (cancelOnFailure) {
      await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason: "PAYMENT_FAILED",
        now,
        onlyIfNoPaymentAttempts: true,
      });
    }
    if (error instanceof PaymentAmountTooSmallError) {
      throw amountTooSmallError();
    }
    throw paymentProviderHttpError();
  }

  const recordResult = await deps.checkout.recordPaymentAttemptIfOrderPending({
    orderId: order.id,
    providerReference: intent.id,
    amount: order.totalAmount,
    currency: order.currency,
    now: deps.clock.now(),
  });

  return { intent, recordResult };
}

async function handleOrphanedIntentAndThrow(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
  emailVerified: boolean,
  intent: PaymentIntentSnapshot,
  recordResult: Exclude<
    RecordPaymentAttemptIfPendingResult,
    { outcome: "RECORDED" }
  >,
  orderNumber: string,
): Promise<never> {
  if (recordResult.payment.status !== "SUCCEEDED") {
    await cancelIntentAndLog(deps, orderNumber, intent.id);
    await markPaymentCancelledAndLog(
      deps,
      orderNumber,
      intent.id,
      recordResult.payment.id,
    );
  }

  if (recordResult.outcome === "ALREADY_CONFIRMED") {
    throw paymentInProgressError(recordResult.orderNumber);
  }

  const latestQuote = await tryLoadFreshCheckoutQuote(
    deps,
    userId,
    input,
    emailVerified,
  );
  throw checkoutChangedError(latestQuote);
}

/**
 * Logs a failed opportunistic confirmation triggered during order creation.
 *
 * These paths already answer `PAYMENT_IN_PROGRESS` and let the status read or
 * webhook reconcile retry, but the original failure would otherwise be silent.
 */
function logConfirmDuringCreateFailure(
  deps: CheckoutUseCaseDependencies,
  orderNumber: string,
  paymentIntentId: string,
  error: unknown,
): void {
  deps.logger.warn("checkout.confirm_during_create_failed", {
    orderNumber,
    paymentIntentId,
    error: error instanceof Error ? error.message : String(error),
  });
}

async function tryLoadFreshCheckoutQuote(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
  emailVerified: boolean,
): Promise<ReturnType<typeof buildCheckoutQuote>["quote"] | undefined> {
  try {
    const now = deps.clock.now();
    const read = await deps.checkout.loadReadContext(userId, now);
    const built = buildCheckoutQuote({
      cartUpdatedAt: read.cartUpdatedAt,
      cartLines: read.cartLines,
      catalog: read.catalog,
      activePendingOrder: read.activePendingOrder,
      shippingZones: read.shippingZones,
      currency: input.currency,
      countryCode: input.shippingAddress.countryCode,
      emailVerified,
      paymentMode: deps.gateway.mode,
      imageUrls: deps.imageUrls,
      now,
    });
    return built.quote;
  } catch {
    deps.logger.warn("checkout.quote_reload_failed", {
      currency: input.currency,
      countryCode: input.shippingAddress.countryCode,
    });
    return undefined;
  }
}

async function handleNonReusedOutcome(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
  emailVerified: boolean,
  reuseResult: Exclude<ReusePendingOrderResult, { outcome: "REUSED" }>,
  orphanedIntent?: {
    providerReference: string;
    paymentId: string;
    orderNumber: string;
  },
): Promise<never> {
  if (orphanedIntent) {
    await cancelIntentAndLog(
      deps,
      orphanedIntent.orderNumber,
      orphanedIntent.providerReference,
    );
    await markPaymentCancelledAndLog(
      deps,
      orphanedIntent.orderNumber,
      orphanedIntent.providerReference,
      orphanedIntent.paymentId,
    );
  }

  if (reuseResult.outcome === "ALREADY_CONFIRMED") {
    throw paymentInProgressError(reuseResult.orderNumber);
  }

  const latestQuote = await tryLoadFreshCheckoutQuote(
    deps,
    userId,
    input,
    emailVerified,
  );
  throw checkoutChangedError(latestQuote);
}

async function cancelSupersededAndReloadOrder(
  deps: CheckoutUseCaseDependencies,
  orderId: string,
  intentId: string,
  paymentId: string,
  orderNumber: string,
): Promise<OrderRecord | null> {
  await cancelIntentAndLog(deps, orderNumber, intentId);
  await markPaymentCancelledAndLog(deps, orderNumber, intentId, paymentId);
  return deps.checkout.findOrderById(orderId);
}

async function reusePendingOrder(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
  emailVerified: boolean,
  order: OrderRecord,
  receiptEmail: string,
  expectedTotalMinor: number,
  freshQuote: ReturnType<typeof buildCheckoutQuote>["quote"],
): Promise<CheckoutOrderCreateResponseDto> {
  let currentOrder = order;

  for (let reusePass = 0; reusePass < 3; reusePass += 1) {
    const now = deps.clock.now();
    const nextExpiresAt = computeOrderExpiry(now);
    const notes = input.notes;

    // Prefer the newest non-cancelled attempt when present; otherwise inspect the latest row.
    const activePayment = [...currentOrder.payments]
      .reverse()
      .find((payment) => payment.status !== "CANCELLED");
    const lastPayment = activePayment ?? currentOrder.payments.at(-1);

    // Crash recovery: order was created but process crashed before inserting a Payment row.
    if (!lastPayment) {
      if (toMinorUnits(currentOrder.totalAmount) !== expectedTotalMinor) {
        throw checkoutChangedError(freshQuote);
      }

      const { intent, recordResult } = await createAndRecordIntentForOrder(
        deps,
        currentOrder,
        receiptEmail,
        1,
        true,
      );
      if (recordResult.outcome === "ACTIVE_ATTEMPT_EXISTS") {
        const reloaded = await cancelSupersededAndReloadOrder(
          deps,
          currentOrder.id,
          intent.id,
          recordResult.payment.id,
          currentOrder.orderNumber,
        );
        if (
          reloaded &&
          reloaded.orderStatus === "PENDING_PAYMENT" &&
          reloaded.paymentStatus === "UNPAID" &&
          reloaded.payments.length > 0
        ) {
          currentOrder = reloaded;
          continue;
        }
        if (
          reloaded &&
          (reloaded.orderStatus === "CONFIRMED" ||
            reloaded.paymentStatus === "PAID")
        ) {
          throw paymentInProgressError(reloaded.orderNumber);
        }
        const latestQuote = await tryLoadFreshCheckoutQuote(
          deps,
          userId,
          input,
          emailVerified,
        );
        throw checkoutChangedError(latestQuote);
      }
      if (recordResult.outcome !== "RECORDED") {
        await handleOrphanedIntentAndThrow(
          deps,
          userId,
          input,
          emailVerified,
          intent,
          recordResult,
          currentOrder.orderNumber,
        );
      }
      const paymentRow = recordResult.payment;

      const reuseResult = await deps.checkout.markOrderAndPaymentReused({
        orderId: currentOrder.id,
        paymentId: paymentRow.id,
        expiresAt: nextExpiresAt,
        notes,
        now,
        staleFailureFingerprint: null,
      });
      if (reuseResult.outcome !== "REUSED") {
        await handleNonReusedOutcome(
          deps,
          userId,
          input,
          emailVerified,
          reuseResult,
          {
            providerReference: intent.id,
            paymentId: paymentRow.id,
            orderNumber: currentOrder.orderNumber,
          },
        );
      }

      if (!intent.clientSecret) {
        throw paymentProviderHttpError();
      }

      return {
        orderNumber: currentOrder.orderNumber,
        clientSecret: intent.clientSecret,
        currency: currentOrder.currency,
        subtotal: currentOrder.subtotalAmount,
        shipping: currentOrder.shippingAmount,
        total: currentOrder.totalAmount,
        expiresAt: nextExpiresAt.toISOString(),
      };
    }

    let intent: PaymentIntentSnapshot;
    try {
      intent = await deps.gateway.retrievePaymentIntent(
        lastPayment.providerReference,
      );
    } catch {
      throw paymentProviderHttpError();
    }

    if (intent.status === "processing" || intent.status === "succeeded") {
      if (intent.status === "succeeded") {
        await confirmPayment(deps, {
          orderId: currentOrder.id,
          providerReference: intent.id,
          amountReceivedMinor: intent.amountReceived,
          currency: intent.currency,
          source: "reconcile",
        }).catch((error: unknown) => {
          logConfirmDuringCreateFailure(
            deps,
            currentOrder.orderNumber,
            intent.id,
            error,
          );
        });
      }
      throw paymentInProgressError(currentOrder.orderNumber);
    }

    if (toMinorUnits(currentOrder.totalAmount) !== expectedTotalMinor) {
      throw checkoutChangedError(freshQuote);
    }

    if (intent.status === "canceled") {
      await deps.checkout.markPaymentCancelled(lastPayment.id);

      const currentBeforeCreate = await deps.checkout.findOrderById(
        currentOrder.id,
      );
      if (
        !currentBeforeCreate ||
        currentBeforeCreate.orderStatus === "CONFIRMED" ||
        currentBeforeCreate.paymentStatus === "PAID"
      ) {
        if (currentBeforeCreate) {
          throw paymentInProgressError(currentBeforeCreate.orderNumber);
        }
        const latestQuote = await tryLoadFreshCheckoutQuote(
          deps,
          userId,
          input,
          emailVerified,
        );
        throw checkoutChangedError(latestQuote);
      }
      if (
        currentBeforeCreate.orderStatus !== "PENDING_PAYMENT" ||
        currentBeforeCreate.paymentStatus !== "UNPAID"
      ) {
        const latestQuote = await tryLoadFreshCheckoutQuote(
          deps,
          userId,
          input,
          emailVerified,
        );
        throw checkoutChangedError(latestQuote);
      }

      if (
        currentBeforeCreate.payments.some(
          (payment) => payment.status === "SUCCEEDED",
        )
      ) {
        throw paymentInProgressError(currentBeforeCreate.orderNumber);
      }

      // If another request already attached an active attempt, reuse/inspect it
      // instead of creating a second live PaymentIntent for the same order.
      const hasActiveAttempt = currentBeforeCreate.payments.some(
        (payment) => payment.status !== "CANCELLED",
      );
      if (hasActiveAttempt) {
        currentOrder = currentBeforeCreate;
        continue;
      }

      const nextAttempt = currentBeforeCreate.payments.length + 1;
      const { intent: freshIntent, recordResult } =
        await createAndRecordIntentForOrder(
          deps,
          currentBeforeCreate,
          receiptEmail,
          nextAttempt,
          false,
        );
      if (recordResult.outcome === "ACTIVE_ATTEMPT_EXISTS") {
        const reloaded = await cancelSupersededAndReloadOrder(
          deps,
          currentOrder.id,
          freshIntent.id,
          recordResult.payment.id,
          currentOrder.orderNumber,
        );
        if (
          reloaded &&
          reloaded.orderStatus === "PENDING_PAYMENT" &&
          reloaded.paymentStatus === "UNPAID"
        ) {
          currentOrder = reloaded;
          continue;
        }
        if (
          reloaded &&
          (reloaded.orderStatus === "CONFIRMED" ||
            reloaded.paymentStatus === "PAID")
        ) {
          throw paymentInProgressError(reloaded.orderNumber);
        }
        const latestQuote = await tryLoadFreshCheckoutQuote(
          deps,
          userId,
          input,
          emailVerified,
        );
        throw checkoutChangedError(latestQuote);
      }
      if (recordResult.outcome !== "RECORDED") {
        await handleOrphanedIntentAndThrow(
          deps,
          userId,
          input,
          emailVerified,
          freshIntent,
          recordResult,
          currentOrder.orderNumber,
        );
      }
      const freshPaymentRow = recordResult.payment;

      const reuseResult = await deps.checkout.markOrderAndPaymentReused({
        orderId: currentOrder.id,
        paymentId: freshPaymentRow.id,
        expiresAt: nextExpiresAt,
        notes,
        now,
        staleFailureFingerprint: null,
      });
      if (reuseResult.outcome !== "REUSED") {
        await handleNonReusedOutcome(
          deps,
          userId,
          input,
          emailVerified,
          reuseResult,
          {
            providerReference: freshIntent.id,
            paymentId: freshPaymentRow.id,
            orderNumber: currentOrder.orderNumber,
          },
        );
      }

      if (!freshIntent.clientSecret) {
        throw paymentProviderHttpError();
      }

      deps.logger.info("checkout.order_reused_fresh_intent", {
        orderNumber: currentOrder.orderNumber,
        paymentIntentId: freshIntent.id,
        attempt: nextAttempt,
      });

      return {
        orderNumber: currentOrder.orderNumber,
        clientSecret: freshIntent.clientSecret,
        currency: currentOrder.currency,
        subtotal: currentOrder.subtotalAmount,
        shipping: currentOrder.shippingAmount,
        total: currentOrder.totalAmount,
        expiresAt: nextExpiresAt.toISOString(),
      };
    }

    const reuseResult = await deps.checkout.markOrderAndPaymentReused({
      orderId: currentOrder.id,
      paymentId: lastPayment.id,
      expiresAt: nextExpiresAt,
      notes,
      now,
      staleFailureFingerprint: intent.lastPaymentError?.fingerprint ?? null,
    });
    if (reuseResult.outcome !== "REUSED") {
      await handleNonReusedOutcome(
        deps,
        userId,
        input,
        emailVerified,
        reuseResult,
      );
    }

    // Defense in depth: re-verify the PaymentIntent after renewing the hold so
    // an in-flight expiry cancel or settlement never exposes a dead client secret.
    let verifiedIntent: PaymentIntentSnapshot;
    try {
      verifiedIntent = await deps.gateway.retrievePaymentIntent(
        lastPayment.providerReference,
      );
    } catch {
      throw paymentProviderHttpError();
    }

    if (
      verifiedIntent.status === "processing" ||
      verifiedIntent.status === "succeeded"
    ) {
      if (verifiedIntent.status === "succeeded") {
        await confirmPayment(deps, {
          orderId: currentOrder.id,
          providerReference: verifiedIntent.id,
          amountReceivedMinor: verifiedIntent.amountReceived,
          currency: verifiedIntent.currency,
          source: "reconcile",
        }).catch((error: unknown) => {
          logConfirmDuringCreateFailure(
            deps,
            currentOrder.orderNumber,
            verifiedIntent.id,
            error,
          );
        });
      }
      throw paymentInProgressError(currentOrder.orderNumber);
    }

    if (verifiedIntent.status === "canceled") {
      const reloaded = await deps.checkout.findOrderById(currentOrder.id);
      if (
        reloaded &&
        reloaded.orderStatus === "PENDING_PAYMENT" &&
        reloaded.paymentStatus === "UNPAID"
      ) {
        currentOrder = reloaded;
        continue;
      }
      if (
        reloaded &&
        (reloaded.orderStatus === "CONFIRMED" ||
          reloaded.paymentStatus === "PAID")
      ) {
        throw paymentInProgressError(reloaded.orderNumber);
      }
      const latestQuote = await tryLoadFreshCheckoutQuote(
        deps,
        userId,
        input,
        emailVerified,
      );
      throw checkoutChangedError(latestQuote);
    }

    if (!verifiedIntent.clientSecret) {
      throw paymentProviderHttpError();
    }

    deps.logger.info("checkout.order_reused", {
      orderNumber: currentOrder.orderNumber,
      paymentIntentId: verifiedIntent.id,
    });

    return {
      orderNumber: currentOrder.orderNumber,
      clientSecret: verifiedIntent.clientSecret,
      currency: currentOrder.currency,
      subtotal: currentOrder.subtotalAmount,
      shipping: currentOrder.shippingAmount,
      total: currentOrder.totalAmount,
      expiresAt: nextExpiresAt.toISOString(),
    };
  }

  const latestQuote = await tryLoadFreshCheckoutQuote(
    deps,
    userId,
    input,
    emailVerified,
  );
  throw checkoutChangedError(latestQuote);
}

/**
 * Inspects and cancels every non-`CANCELLED` PaymentIntent on an existing
 * pending order at Stripe BEFORE any replacement DB transaction starts.
 * Returns the provider references confirmed canceled at Stripe. Throws
 * `PAYMENT_IN_PROGRESS` (409) or `PAYMENT_PROVIDER_ERROR` (502) without
 * mutating the database.
 */
async function cancelPriorPendingIntentsAtStripe(
  deps: CheckoutUseCaseDependencies,
  priorOrder: OrderRecord,
  alreadyCancelled: ReadonlySet<string>,
): Promise<string[]> {
  const activePayments = priorOrder.payments.filter(
    (payment) =>
      payment.status !== "CANCELLED" &&
      !alreadyCancelled.has(payment.providerReference),
  );

  const newlyCancelled: string[] = [];

  for (const activePayment of activePayments) {
    let current: PaymentIntentSnapshot;
    try {
      current = await deps.gateway.retrievePaymentIntent(
        activePayment.providerReference,
      );
    } catch {
      throw paymentProviderHttpError();
    }

    if (current.status === "processing" || current.status === "succeeded") {
      if (current.status === "succeeded") {
        await confirmPayment(deps, {
          orderId: priorOrder.id,
          providerReference: current.id,
          amountReceivedMinor: current.amountReceived,
          currency: current.currency,
          source: "reconcile",
        }).catch((error: unknown) => {
          logConfirmDuringCreateFailure(
            deps,
            priorOrder.orderNumber,
            current.id,
            error,
          );
        });
      }
      throw paymentInProgressError(priorOrder.orderNumber);
    }

    if (current.status === "canceled") {
      newlyCancelled.push(activePayment.providerReference);
      continue;
    }

    let cancelled: PaymentIntentSnapshot;
    try {
      cancelled = await deps.gateway.cancelPaymentIntent(current.id);
    } catch {
      throw paymentProviderHttpError();
    }

    if (cancelled.status === "processing" || cancelled.status === "succeeded") {
      throw paymentInProgressError(priorOrder.orderNumber);
    }

    newlyCancelled.push(activePayment.providerReference);
  }

  return newlyCancelled;
}

/**
 * Inspects the active PaymentIntent on an existing pending order before an
 * unavailable-line drift response. Preserves AC-8 ordering (`PAYMENT_IN_PROGRESS`
 * before `CHECKOUT_CHANGED`) so a shopper with a payment already processing can
 * still reach the completion URL, without cancelling or mutating anything.
 */
async function assertNoPendingPaymentInProgress(
  deps: CheckoutUseCaseDependencies,
  pendingOrder: OrderRecord | null,
): Promise<void> {
  if (!pendingOrder) {
    return;
  }

  const activePayment = [...pendingOrder.payments]
    .reverse()
    .find((payment) => payment.status !== "CANCELLED");
  if (!activePayment) {
    return;
  }

  let current: PaymentIntentSnapshot;
  try {
    current = await deps.gateway.retrievePaymentIntent(
      activePayment.providerReference,
    );
  } catch {
    throw paymentProviderHttpError();
  }

  if (current.status === "processing" || current.status === "succeeded") {
    if (current.status === "succeeded") {
      await confirmPayment(deps, {
        orderId: pendingOrder.id,
        providerReference: current.id,
        amountReceivedMinor: current.amountReceived,
        currency: current.currency,
        source: "reconcile",
      }).catch((error: unknown) => {
        logConfirmDuringCreateFailure(
          deps,
          pendingOrder.orderNumber,
          current.id,
          error,
        );
      });
    }
    throw paymentInProgressError(pendingOrder.orderNumber);
  }
}

/**
 * Creates, reuses, or replaces a customer's `PENDING_PAYMENT` order and returns
 * a live Stripe PaymentIntent `clientSecret` following Spec 0009 AC-8, AC-9,
 * and AC-10.
 */
export async function createCheckoutOrder(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
): Promise<CheckoutOrderCreateResponseDto> {
  // 1. Precondition: payments enabled
  if (deps.gateway.mode === "disabled") {
    throw paymentsDisabledError();
  }

  // 2. Precondition: authenticated & verified email
  const user = await deps.checkout.findCustomerProfile(userId);
  if (!user) {
    throw new CheckoutApplicationError(
      401,
      "INVALID_SESSION",
      "Sign in to continue.",
    );
  }
  if (!user.emailVerified) {
    throw emailUnverifiedError();
  }

  await lazilyExpireUserPendingOrder(deps, userId);

  const expectedTotalMinor = toMinorUnits(input.expectedTotal);
  const addressSnapshot = buildOrderAddressSnapshot(input.shippingAddress);

  // Bounded retry loop handles concurrent requests that attach a PaymentIntent
  // or insert a pending order between our unlocked pre-check and acquiring the lock.
  const cancelledProviderReferences = new Set<string>();
  let replacedOrderId: string | null = null;

  for (let pass = 0; pass < 3; pass += 1) {
    const preNow = deps.clock.now();
    const preRead = await deps.checkout.loadReadContext(userId, preNow);
    const preBuilt = buildCheckoutQuote({
      cartUpdatedAt: preRead.cartUpdatedAt,
      cartLines: preRead.cartLines,
      catalog: preRead.catalog,
      activePendingOrder: preRead.activePendingOrder,
      shippingZones: preRead.shippingZones,
      currency: input.currency,
      countryCode: input.shippingAddress.countryCode,
      emailVerified: user.emailVerified,
      paymentMode: deps.gateway.mode,
      imageUrls: deps.imageUrls,
      now: preNow,
    });

    // 3. Precondition: shipping available
    if (preBuilt.selectedZone === null || preBuilt.totalMinor === null) {
      throw shippingUnavailableError();
    }

    // 4. Precondition: cart ready (empty cart -> 422; newly sold out item whose
    //    removal changes total vs expectedTotal -> 409 CHECKOUT_CHANGED per AC-9)
    if (preBuilt.quote.lines.length === 0) {
      throw cartNotReadyError();
    }
    if (preBuilt.hasUnavailableItems) {
      if (preBuilt.totalMinor !== expectedTotalMinor) {
        await assertNoPendingPaymentInProgress(
          deps,
          preRead.activePendingOrder,
        );
        throw checkoutChangedError(preBuilt.quote);
      }
      throw cartNotReadyError();
    }

    const preFingerprint = buildOrderFingerprint(preBuilt, input);
    const existingPending = preRead.activePendingOrder;

    // 5. Reuse an order whose fingerprint still matches.
    if (
      existingPending &&
      existingPending.checkoutFingerprint === preFingerprint
    ) {
      if (preBuilt.loweredToPersist.length > 0 && preRead.cartId) {
        await deps.checkout.lowerCartItemQuantitiesSilently(
          preRead.cartId,
          preRead.cartUpdatedAt,
          preBuilt.loweredToPersist,
        );
        throw checkoutChangedError(preBuilt.quote);
      }
      return reusePendingOrder(
        deps,
        userId,
        input,
        user.emailVerified,
        existingPending,
        user.email,
        expectedTotalMinor,
        preBuilt.quote,
      );
    }

    // 6. Check quote drift before touching Stripe so a request that cannot
    //    replace the order never cancels the existing payment attempt. Still
    //    re-checked inside the lock. `assertNoPendingPaymentInProgress` keeps
    //    AC-8 ordering (PAYMENT_IN_PROGRESS before CHECKOUT_CHANGED).
    if (
      preBuilt.loweredToPersist.length > 0 ||
      preBuilt.totalMinor !== expectedTotalMinor
    ) {
      await assertNoPendingPaymentInProgress(deps, existingPending);
      if (preBuilt.loweredToPersist.length > 0 && preRead.cartId) {
        await deps.checkout.lowerCartItemQuantitiesSilently(
          preRead.cartId,
          preRead.cartUpdatedAt,
          preBuilt.loweredToPersist,
        );
      }
      throw checkoutChangedError(preBuilt.quote);
    }

    // 7. Inspect and cancel the existing order's PaymentIntent at Stripe
    //    OUTSIDE the DB tx now that a replacement is actually possible.
    if (existingPending) {
      const newlyCancelled = await cancelPriorPendingIntentsAtStripe(
        deps,
        existingPending,
        cancelledProviderReferences,
      );
      for (const providerReference of newlyCancelled) {
        cancelledProviderReferences.add(providerReference);
      }
      replacedOrderId = existingPending.id;
    }

    // 8. Lock customer cart row, re-validate, reserve stock in sorted variantId order, commit order
    type LockOutcome =
      | { kind: "CREATED"; order: OrderRecord }
      | {
          kind: "CHANGED";
          quote: ReturnType<typeof buildCheckoutQuote>["quote"];
          lowered: LoweredCartItemUpdate[];
          cartId: string | null;
          cartUpdatedAt: Date | null;
        }
      | {
          kind: "REUSE";
          order: OrderRecord;
          quote: ReturnType<typeof buildCheckoutQuote>["quote"];
        }
      | { kind: "RETRY_REPLACE" };

    let outcome: LockOutcome;
    try {
      const txNow = deps.clock.now();
      outcome = await deps.checkout.withLockedCustomerCart(
        userId,
        txNow,
        async (tx): Promise<LockOutcome> => {
          const lockedBuilt = buildCheckoutQuote({
            cartUpdatedAt: tx.context.cartUpdatedAt,
            cartLines: tx.context.cartLines,
            catalog: tx.context.catalog,
            activePendingOrder: tx.context.activePendingOrder,
            shippingZones: tx.context.shippingZones,
            currency: input.currency,
            countryCode: input.shippingAddress.countryCode,
            emailVerified: user.emailVerified,
            paymentMode: deps.gateway.mode,
            imageUrls: deps.imageUrls,
            now: txNow,
          });

          if (
            lockedBuilt.selectedZone === null ||
            lockedBuilt.totalMinor === null
          ) {
            throw shippingUnavailableError();
          }

          if (lockedBuilt.quote.lines.length === 0) {
            throw cartNotReadyError();
          }
          if (lockedBuilt.hasUnavailableItems) {
            if (lockedBuilt.totalMinor !== expectedTotalMinor) {
              return {
                kind: "CHANGED",
                quote: lockedBuilt.quote,
                lowered: lockedBuilt.loweredToPersist,
                cartId: tx.context.cartId,
                cartUpdatedAt: tx.context.cartUpdatedAt,
              };
            }
            throw cartNotReadyError();
          }

          const lockedFingerprint = buildOrderFingerprint(lockedBuilt, input);
          const lockedPending = tx.context.activePendingOrder;

          if (lockedPending) {
            if (lockedPending.checkoutFingerprint === lockedFingerprint) {
              return {
                kind: "REUSE",
                order: lockedPending,
                quote: lockedBuilt.quote,
              };
            }
            const hasUncancelledPayment = lockedPending.payments.some(
              (payment) =>
                payment.status !== "CANCELLED" &&
                !cancelledProviderReferences.has(payment.providerReference),
            );
            if (hasUncancelledPayment) {
              return { kind: "RETRY_REPLACE" };
            }
          }

          if (
            lockedBuilt.loweredToPersist.length > 0 ||
            lockedBuilt.totalMinor !== expectedTotalMinor
          ) {
            return {
              kind: "CHANGED",
              quote: lockedBuilt.quote,
              lowered: lockedBuilt.loweredToPersist,
              cartId: tx.context.cartId,
              cartUpdatedAt: tx.context.cartUpdatedAt,
            };
          }

          const totalAmount = lockedBuilt.quote.total;
          if (totalAmount === null) {
            throw shippingUnavailableError();
          }

          const expiresAt = computeOrderExpiry(txNow);
          const committed = await tx.createOrReplacePendingOrder({
            replaceOrder: lockedPending
              ? {
                  id: lockedPending.id,
                  items: lockedPending.items
                    .filter(
                      (item): item is typeof item & { variantId: string } =>
                        item.variantId !== null,
                    )
                    .map((item) => ({
                      variantId: item.variantId,
                      quantity: item.quantity,
                    })),
                  cancelledProviderReferences: [...cancelledProviderReferences],
                }
              : null,
            newOrder: {
              userId,
              currency: input.currency,
              subtotalAmount: lockedBuilt.quote.subtotal,
              shippingAmount: lockedBuilt.selectedZone.amount,
              totalAmount,
              shippingAddress: addressSnapshot,
              notes: input.notes,
              expiresAt,
              checkoutFingerprint: lockedFingerprint,
              items: lockedBuilt.quote.lines.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                productTitle: line.title ?? "Item",
                variantDescription: line.variantLabel,
                unitPrice:
                  input.currency === "BDT"
                    ? (line.unitPriceBdt ?? 0)
                    : (line.unitPriceUsd ?? 0),
                quantity: line.quantity,
                totalPrice: line.lineTotal,
              })),
              now: txNow,
            },
          });

          if (
            committed.status === "NEEDS_STRIPE_CANCEL" ||
            committed.status === "REPLACE_CONFLICT"
          ) {
            return { kind: "RETRY_REPLACE" };
          }

          if (committed.status === "INSUFFICIENT_STOCK") {
            return {
              kind: "CHANGED",
              quote: lockedBuilt.quote,
              lowered: [],
              cartId: tx.context.cartId,
              cartUpdatedAt: tx.context.cartUpdatedAt,
            };
          }

          if (lockedPending) {
            replacedOrderId = lockedPending.id;
          }

          return { kind: "CREATED", order: committed.order };
        },
      );
    } catch (error) {
      if (error instanceof InsufficientStockRollbackError) {
        let freshQuote:
          ReturnType<typeof buildCheckoutQuote>["quote"] | undefined;
        try {
          const freshNow = deps.clock.now();
          const freshRead = await deps.checkout.loadReadContext(
            userId,
            freshNow,
          );
          const freshBuilt = buildCheckoutQuote({
            cartUpdatedAt: freshRead.cartUpdatedAt,
            cartLines: freshRead.cartLines,
            catalog: freshRead.catalog,
            activePendingOrder: freshRead.activePendingOrder,
            shippingZones: freshRead.shippingZones,
            currency: input.currency,
            countryCode: input.shippingAddress.countryCode,
            emailVerified: user.emailVerified,
            paymentMode: deps.gateway.mode,
            imageUrls: deps.imageUrls,
            now: freshNow,
          });
          if (freshBuilt.loweredToPersist.length > 0 && freshRead.cartId) {
            await deps.checkout.lowerCartItemQuantitiesSilently(
              freshRead.cartId,
              freshRead.cartUpdatedAt,
              freshBuilt.loweredToPersist,
            );
          }
          freshQuote = freshBuilt.quote;
        } catch {
          deps.logger.warn("checkout.quote_reload_failed", {
            currency: input.currency,
            countryCode: input.shippingAddress.countryCode,
          });
        }
        throw checkoutChangedError(freshQuote);
      }
      throw error;
    }

    if (outcome.kind === "RETRY_REPLACE") {
      continue;
    }

    if (outcome.kind === "REUSE") {
      return reusePendingOrder(
        deps,
        userId,
        input,
        user.emailVerified,
        outcome.order,
        user.email,
        expectedTotalMinor,
        outcome.quote,
      );
    }

    if (outcome.kind === "CHANGED") {
      if (outcome.lowered.length > 0 && outcome.cartId) {
        await deps.checkout.lowerCartItemQuantitiesSilently(
          outcome.cartId,
          outcome.cartUpdatedAt,
          outcome.lowered,
        );
      }
      throw checkoutChangedError(outcome.quote);
    }

    // 8. Order committed! Create Stripe PaymentIntent outside the transaction
    //    and attach it atomically only while the order is still PENDING_PAYMENT.
    const order = outcome.order;
    const { intent, recordResult } = await createAndRecordIntentForOrder(
      deps,
      order,
      user.email,
      1,
      true,
    );

    if (recordResult.outcome === "ACTIVE_ATTEMPT_EXISTS") {
      const reloaded = await cancelSupersededAndReloadOrder(
        deps,
        order.id,
        intent.id,
        recordResult.payment.id,
        order.orderNumber,
      );
      if (
        reloaded &&
        reloaded.orderStatus === "PENDING_PAYMENT" &&
        reloaded.paymentStatus === "UNPAID"
      ) {
        return reusePendingOrder(
          deps,
          userId,
          input,
          user.emailVerified,
          reloaded,
          user.email,
          expectedTotalMinor,
          preBuilt.quote,
        );
      }
      if (
        reloaded &&
        (reloaded.orderStatus === "CONFIRMED" ||
          reloaded.paymentStatus === "PAID")
      ) {
        throw paymentInProgressError(reloaded.orderNumber);
      }
      const latestQuote = await tryLoadFreshCheckoutQuote(
        deps,
        userId,
        input,
        user.emailVerified,
      );
      throw checkoutChangedError(latestQuote);
    }

    if (recordResult.outcome !== "RECORDED") {
      await handleOrphanedIntentAndThrow(
        deps,
        userId,
        input,
        user.emailVerified,
        intent,
        recordResult,
        order.orderNumber,
      );
    }

    if (!intent.clientSecret) {
      await cancelIntentAndLog(deps, order.orderNumber, intent.id);
      await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason: "PAYMENT_FAILED",
        now: deps.clock.now(),
        expectedProviderReference: intent.id,
      });
      throw paymentProviderHttpError();
    }

    deps.logger.info("checkout.order_created", {
      orderNumber: order.orderNumber,
      paymentIntentId: intent.id,
      currency: order.currency,
      totalAmount: order.totalAmount,
      replacedOrderId,
    });

    return {
      orderNumber: order.orderNumber,
      clientSecret: intent.clientSecret,
      currency: order.currency,
      subtotal: order.subtotalAmount,
      shipping: order.shippingAmount,
      total: order.totalAmount,
      expiresAt: (
        order.expiresAt ?? computeOrderExpiry(deps.clock.now())
      ).toISOString(),
    };
  }

  const latestQuote = await tryLoadFreshCheckoutQuote(
    deps,
    userId,
    input,
    user.emailVerified,
  );
  throw checkoutChangedError(latestQuote);
}
