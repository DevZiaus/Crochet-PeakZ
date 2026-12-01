import { computeDeferredProcessingExpiry } from "../../domain/checkout/index.js";
import {
  confirmPayment,
  type ConfirmPaymentDependencies,
} from "./confirm-payment.js";

/** Result of processing one expired `PENDING_PAYMENT` order candidate. */
export type ExpireSingleOrderOutcome =
  "EXPIRED" | "CONFIRMED" | "DEFERRED_PROCESSING" | "SKIPPED";

/**
 * Inspects and expires a single past due `PENDING_PAYMENT` order safely:
 * Stripe network calls always run outside any database transaction, and the
 * final DB cancellation uses single row `FOR UPDATE SKIP LOCKED`.
 */
export async function expireSingleOrder(
  deps: ConfirmPaymentDependencies,
  orderId: string,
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

  if (latestActivePayment && deps.gateway.mode !== "disabled") {
    const intent = await deps.gateway.retrievePaymentIntent(
      latestActivePayment.providerReference,
    );

    if (intent.status === "succeeded") {
      await confirmPayment(deps, {
        orderId: order.id,
        providerReference: intent.id,
        amountReceivedMinor: intent.amountReceived,
        currency: intent.currency,
        source: "sweep",
      });
      return "CONFIRMED";
    }

    if (intent.status === "processing") {
      const deferredUntil = computeDeferredProcessingExpiry(
        now,
        order.createdAt,
      );
      await deps.checkout.deferPendingOrderExpiry(order.id, deferredUntil);
      deps.logger.info("checkout.order_expiry_deferred_processing", {
        orderNumber: order.orderNumber,
        paymentIntentId: intent.id,
        nextExpiresAt: deferredUntil.toISOString(),
      });
      return "DEFERRED_PROCESSING";
    }

    if (intent.status !== "canceled") {
      const cancelledIntent = await deps.gateway.cancelPaymentIntent(intent.id);
      if (cancelledIntent.status === "succeeded") {
        await confirmPayment(deps, {
          orderId: order.id,
          providerReference: cancelledIntent.id,
          amountReceivedMinor: cancelledIntent.amountReceived,
          currency: cancelledIntent.currency,
          source: "sweep",
        });
        return "CONFIRMED";
      }
      if (cancelledIntent.status === "processing") {
        const deferredUntil = computeDeferredProcessingExpiry(
          now,
          order.createdAt,
        );
        await deps.checkout.deferPendingOrderExpiry(order.id, deferredUntil);
        return "DEFERRED_PROCESSING";
      }
    }
  }

  const cancelled = await deps.checkout.cancelPendingOrderAndReleaseStock({
    orderId: order.id,
    reason: "EXPIRED",
    now,
    skipLocked: true,
  });

  if (cancelled) {
    deps.logger.info("checkout.order_expired", {
      orderNumber: order.orderNumber,
      paymentIntentId: latestActivePayment?.providerReference ?? null,
    });
    return "EXPIRED";
  }

  return "SKIPPED";
}

/**
 * Fetches up to `limit` (default 50) expired `PENDING_PAYMENT` order IDs
 * without holding a lock and processes them one by one so a single transient
 * Stripe failure or `processing` intent never blocks the batch.
 */
export async function expireStaleOrdersBatch(
  deps: ConfirmPaymentDependencies,
  limit = 50,
): Promise<{
  checked: number;
  expired: number;
  confirmed: number;
  deferred: number;
  failed: number;
}> {
  const now = deps.clock.now();
  const orderIds = await deps.checkout.findExpiredPendingOrderIds(now, limit);

  let expired = 0;
  let confirmed = 0;
  let deferred = 0;
  let failed = 0;

  for (const orderId of orderIds) {
    try {
      const outcome = await expireSingleOrder(deps, orderId);
      if (outcome === "EXPIRED") expired += 1;
      else if (outcome === "CONFIRMED") confirmed += 1;
      else if (outcome === "DEFERRED_PROCESSING") deferred += 1;
    } catch (error) {
      failed += 1;
      deps.logger.error("checkout.order_expiry_failed", {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    checked: orderIds.length,
    expired,
    confirmed,
    deferred,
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
