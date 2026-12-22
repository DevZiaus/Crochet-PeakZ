import {
  computeDeferredProcessingExpiry,
  resolveCancelReasonForStripeCanceled,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import {
  confirmPayment,
  type ConfirmPaymentDependencies,
} from "./confirm-payment.js";
import type { OrderRecord, PaymentIntentSnapshot } from "./ports.js";

/** Result of processing one expired `PENDING_PAYMENT` order candidate. */
export type ExpireSingleOrderOutcome =
  | "EXPIRED"
  | "CANCELLED"
  | "CONFIRMED"
  | "DEFERRED_PROCESSING"
  | "MISMATCH"
  | "REFUNDED"
  | "REFUND_PENDING"
  | "SKIPPED";

async function handleSucceededIntentDuringExpiry(
  deps: ConfirmPaymentDependencies,
  order: OrderRecord,
  intent: PaymentIntentSnapshot,
  now: Date,
): Promise<ExpireSingleOrderOutcome> {
  const result = await confirmPayment(deps, {
    orderId: order.id,
    providerReference: intent.id,
    amountReceivedMinor: intent.amountReceived,
    currency: intent.currency,
    source: "sweep",
  });

  if (result.outcome === "CONFIRMED") {
    return "CONFIRMED";
  }
  if (result.outcome === "REFUNDED") {
    return "REFUNDED";
  }
  if (
    result.outcome === "REFUND_PENDING" ||
    result.outcome === "REFUND_FAILED"
  ) {
    return "REFUND_PENDING";
  }
  if (result.outcome === "MISMATCH") {
    const expectedAmountMinor = toMinorUnits(order.totalAmount);
    const failureMessage = `Payment mismatch: expected ${order.currency} ${String(expectedAmountMinor)} minor, received ${intent.currency} ${String(intent.amountReceived)} minor.`;
    const cancelled = await deps.checkout.cancelPendingOrderForPaymentMismatch({
      orderId: order.id,
      providerReference: intent.id,
      failureMessage,
      now,
      skipLocked: true,
    });
    deps.logger.error("checkout.order_expiry_payment_mismatch", {
      orderNumber: order.orderNumber,
      paymentIntentId: intent.id,
      expectedAmountMinor,
      receivedAmountMinor: intent.amountReceived,
      expectedCurrency: order.currency,
      receivedCurrency: intent.currency,
      cancelled,
    });
    return cancelled ? "MISMATCH" : "SKIPPED";
  }
  return "SKIPPED";
}

/**
 * Inspects and expires a single past due `PENDING_PAYMENT` order safely:
 * Stripe network calls always run outside any database transaction, and the
 * final DB cancellation uses single row `FOR UPDATE SKIP LOCKED`.
 *
 * @param deps Checkout dependencies.
 * @param orderId Order to inspect.
 * @param shouldStop Optional check consulted before each Stripe call so a
 *   graceful shutdown never starts a second sequential request. A stopped
 *   order is left for the next sweep, which stays idempotent.
 */
export async function expireSingleOrder(
  deps: ConfirmPaymentDependencies,
  orderId: string,
  shouldStop?: () => boolean,
): Promise<ExpireSingleOrderOutcome> {
  const order = await deps.checkout.findOrderById(orderId);
  const now = deps.clock.now();

  if (
    !order ||
    order.orderStatus !== "PENDING_PAYMENT" ||
    order.expiresAt === null ||
    order.expiresAt.getTime() > now.getTime()
  ) {
    return "SKIPPED";
  }

  const latestActivePayment = [...order.payments]
    .reverse()
    .find((payment) => payment.status !== "CANCELLED");
  let confirmedRemoteCanceled = false;

  if (latestActivePayment && deps.gateway.mode !== "disabled") {
    if (shouldStop?.()) {
      return "SKIPPED";
    }
    const intent = await deps.gateway.retrievePaymentIntent(
      latestActivePayment.providerReference,
    );

    if (intent.status === "succeeded") {
      if (shouldStop?.()) {
        return "SKIPPED";
      }
      return handleSucceededIntentDuringExpiry(
        deps,
        order,
        intent,
        deps.clock.now(),
      );
    }

    if (intent.status === "processing") {
      const deferredUntil = computeDeferredProcessingExpiry(
        now,
        order.createdAt,
      );
      if (deferredUntil !== null) {
        await deps.checkout.deferPendingOrderExpiry(
          order.id,
          deferredUntil,
          now,
        );
        deps.logger.info("checkout.order_expiry_deferred_processing", {
          orderNumber: order.orderNumber,
          paymentIntentId: intent.id,
          nextExpiresAt: deferredUntil.toISOString(),
        });
        return "DEFERRED_PROCESSING";
      }
      deps.logger.warn("checkout.order_processing_hold_cap_reached", {
        orderNumber: order.orderNumber,
        paymentIntentId: intent.id,
      });
    } else if (intent.status === "canceled") {
      confirmedRemoteCanceled = true;
    } else {
      // Re-verify freshness before cancelling at Stripe so a hold renewed
      // during retrievePaymentIntent is never cancelled out from under the customer.
      const freshBeforeCancel = await deps.checkout.findOrderById(order.id);
      const beforeCancelNow = deps.clock.now();
      const freshLatestActive = freshBeforeCancel
        ? [...freshBeforeCancel.payments]
            .reverse()
            .find((payment) => payment.status !== "CANCELLED")
        : undefined;
      if (
        !freshBeforeCancel ||
        freshBeforeCancel.orderStatus !== "PENDING_PAYMENT" ||
        freshBeforeCancel.expiresAt === null ||
        freshBeforeCancel.expiresAt.getTime() > beforeCancelNow.getTime() ||
        freshLatestActive?.providerReference !== intent.id
      ) {
        return "SKIPPED";
      }

      if (shouldStop?.()) {
        return "SKIPPED";
      }

      let cancelledIntent: PaymentIntentSnapshot;
      try {
        const cancelOptions = shouldStop ? { shouldStop } : undefined;
        cancelledIntent = await deps.gateway.cancelPaymentIntent(
          intent.id,
          cancelOptions,
        );
      } catch (error) {
        if (shouldStop?.()) {
          return "SKIPPED";
        }
        throw error;
      }
      if (cancelledIntent.status === "succeeded") {
        if (shouldStop?.()) {
          return "SKIPPED";
        }
        return handleSucceededIntentDuringExpiry(
          deps,
          order,
          cancelledIntent,
          deps.clock.now(),
        );
      }
      if (cancelledIntent.status === "processing") {
        const processingNow = deps.clock.now();
        const deferredUntil = computeDeferredProcessingExpiry(
          processingNow,
          order.createdAt,
        );
        if (deferredUntil !== null) {
          await deps.checkout.deferPendingOrderExpiry(
            order.id,
            deferredUntil,
            processingNow,
          );
          deps.logger.info("checkout.order_expiry_deferred_processing", {
            orderNumber: order.orderNumber,
            paymentIntentId: cancelledIntent.id,
            nextExpiresAt: deferredUntil.toISOString(),
          });
          return "DEFERRED_PROCESSING";
        }
        deps.logger.warn("checkout.order_processing_hold_cap_reached", {
          orderNumber: order.orderNumber,
          paymentIntentId: cancelledIntent.id,
        });
      } else if (cancelledIntent.status === "canceled") {
        confirmedRemoteCanceled = true;
      }
    }
  }

  const cancelNow = deps.clock.now();
  const cancelled = await deps.checkout.cancelPendingOrderAndReleaseStock({
    orderId: order.id,
    reason: "EXPIRED",
    now: cancelNow,
    skipLocked: true,
    ...(latestActivePayment
      ? { expectedProviderReference: latestActivePayment.providerReference }
      : {}),
  });

  if (cancelled) {
    deps.logger.info("checkout.order_expired", {
      orderNumber: order.orderNumber,
      paymentIntentId: latestActivePayment?.providerReference ?? null,
    });
    return "EXPIRED";
  }

  // If Stripe confirmed the active PaymentIntent is canceled while a concurrent
  // reuse renewed `expiresAt`, reconcile the order instead of leaving a live
  // stock hold bound to an unusable PaymentIntent. The repository still guards
  // on `expectedProviderReference` so a newer active attempt stays untouched.
  if (confirmedRemoteCanceled && latestActivePayment) {
    const refreshed = await deps.checkout.findOrderById(order.id);
    if (refreshed && refreshed.orderStatus === "PENDING_PAYMENT") {
      const refreshedLatestActive = [...refreshed.payments]
        .reverse()
        .find((payment) => payment.status !== "CANCELLED");
      if (
        refreshedLatestActive &&
        refreshedLatestActive.providerReference !==
          latestActivePayment.providerReference
      ) {
        return "SKIPPED";
      }

      const reconcileNow = deps.clock.now();
      const reason = resolveCancelReasonForStripeCanceled(
        refreshed.expiresAt,
        reconcileNow,
      );
      const reconciled = await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason,
        now: reconcileNow,
        skipLocked: false,
        expectedProviderReference: latestActivePayment.providerReference,
      });
      if (reconciled) {
        if (reason === "EXPIRED") {
          deps.logger.info("checkout.order_expired", {
            orderNumber: order.orderNumber,
            paymentIntentId: latestActivePayment.providerReference,
          });
          return "EXPIRED";
        }
        deps.logger.info("checkout.order_cancelled_after_remote_cancel", {
          orderNumber: order.orderNumber,
          paymentIntentId: latestActivePayment.providerReference,
          reason,
        });
        return "CANCELLED";
      }

      if (reason === "EXPIRED") {
        // The hold was renewed while waiting for the row lock; fall back to
        // `PAYMENT_FAILED` while still verifying `expectedProviderReference`.
        const fallbackCancelled =
          await deps.checkout.cancelPendingOrderAndReleaseStock({
            orderId: order.id,
            reason: "PAYMENT_FAILED",
            now: deps.clock.now(),
            skipLocked: false,
            expectedProviderReference: latestActivePayment.providerReference,
          });
        if (fallbackCancelled) {
          deps.logger.info("checkout.order_cancelled_after_remote_cancel", {
            orderNumber: order.orderNumber,
            paymentIntentId: latestActivePayment.providerReference,
            reason: "PAYMENT_FAILED",
          });
          return "CANCELLED";
        }
      }
    }
  }

  return "SKIPPED";
}

/**
 * Fetches up to `limit` (default 50) expired `PENDING_PAYMENT` order IDs
 * without holding a lock and processes them one by one so a single transient
 * Stripe failure or `processing` intent never blocks the batch.
 *
 * @param deps Checkout dependencies.
 * @param limit Maximum orders to process in this batch.
 * @param shouldStop Optional check consulted between orders so a graceful
 *   shutdown can drain the batch early without killing an in flight order.
 */
export async function expireStaleOrdersBatch(
  deps: ConfirmPaymentDependencies,
  limit = 50,
  shouldStop?: () => boolean,
): Promise<{
  checked: number;
  expired: number;
  confirmed: number;
  deferred: number;
  mismatched: number;
  failed: number;
}> {
  const now = deps.clock.now();
  const orderIds = await deps.checkout.findExpiredPendingOrderIds(now, limit);

  let expired = 0;
  let confirmed = 0;
  let deferred = 0;
  let mismatched = 0;
  let failed = 0;
  let processed = 0;

  for (const orderId of orderIds) {
    if (shouldStop?.()) {
      break;
    }
    processed += 1;
    try {
      const outcome = await expireSingleOrder(deps, orderId, shouldStop);
      if (outcome === "EXPIRED") expired += 1;
      else if (outcome === "CONFIRMED") confirmed += 1;
      else if (outcome === "DEFERRED_PROCESSING") deferred += 1;
      else if (outcome === "MISMATCH") mismatched += 1;
    } catch (error) {
      failed += 1;
      deps.logger.error("checkout.order_expiry_failed", {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      await deps.checkout
        .recordExpiryAttemptFailure(orderId, deps.clock.now())
        .catch(() => undefined);
    }
  }

  return {
    checked: processed,
    expired,
    confirmed,
    deferred,
    mismatched,
    failed,
  };
}

/**
 * Lazily expires the signed in customer's active `PENDING_PAYMENT` order if
 * it has passed `expiresAt`. Called before checkout reads, order creation,
 * and status reads.
 */
export async function lazilyExpireUserPendingOrder(
  deps: ConfirmPaymentDependencies,
  userId: string,
): Promise<void> {
  const pending = await deps.checkout.findPendingOrderByUserId(userId);
  if (!pending || pending.expiresAt === null) {
    return;
  }
  const now = deps.clock.now();
  if (pending.expiresAt.getTime() > now.getTime()) {
    return;
  }
  try {
    await expireSingleOrder(deps, pending.id);
  } catch (error) {
    deps.logger.warn("checkout.lazy_expiry_failed", {
      orderNumber: pending.orderNumber,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
