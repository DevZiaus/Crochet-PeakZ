import {
  isAutomaticLateSuccessRefundMetadata,
  isMatchingFullOrderRefund,
  mapGatewayRefundStatus,
  resolveCancelReasonForStripeCanceled,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import {
  confirmPayment,
  type ConfirmPaymentDependencies,
} from "./confirm-payment.js";
import { WebhookInProgressError } from "./errors.js";

/**
 * Verifies, deduplicates, and dispatches an inbound Stripe webhook delivery.
 *
 * - Missing or invalid signature throws `WebhookSignatureError` (400, nothing written).
 * - Duplicate processed events answer 200 without changes.
 * - Duplicate deliveries still in flight throw `WebhookInProgressError` (500)
 *   so Stripe retries after the grace window instead of marking the event done.
 * - Unhandled event types, missing orders, and mismatches mark `processedAt`
 *   and answer 200.
 * - Transient processing errors propagate (500) leaving `processedAt` null so
 *   Stripe retries cleanly.
 */
export async function handleStripeWebhook(
  deps: ConfirmPaymentDependencies,
  rawBody: Buffer,
  signatureHeader: string,
): Promise<{ received: true }> {
  const event = deps.gateway.verifyWebhookEvent(rawBody, signatureHeader);
  const now = deps.clock.now();

  const claim = await deps.checkout.claimWebhookEvent({
    eventId: event.id,
    type: event.type,
    now,
  });

  if (claim.status === "ALREADY_PROCESSED") {
    deps.logger.info("checkout.webhook_duplicate_ignored", {
      eventId: event.id,
      type: event.type,
    });
    return { received: true };
  }

  if (claim.status === "IN_PROGRESS") {
    deps.logger.info("checkout.webhook_in_progress_ignored", {
      eventId: event.id,
      type: event.type,
    });
    // A 2xx would tell Stripe this event is delivered while the first delivery
    // is still running. If that delivery dies before marking the row processed,
    // no retry would remain. Fail transiently so Stripe retries after the grace
    // window, when the row is reclaimed as RETRY_UNPROCESSED.
    throw new WebhookInProgressError();
  }

  const intent = event.paymentIntent;

  if (event.type === "payment_intent.succeeded" && intent) {
    const order = await deps.checkout.findOrderByProviderReferenceOrId(
      intent.id,
      intent.metadata["orderId"],
    );

    if (!order) {
      deps.logger.warn("checkout.webhook_order_missing", {
        eventId: event.id,
        type: event.type,
        paymentIntentId: intent.id,
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    await confirmPayment(deps, {
      orderId: order.id,
      providerReference: intent.id,
      amountReceivedMinor: intent.amountReceived,
      currency: intent.currency,
      source: "webhook",
    });

    await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
    return { received: true };
  }

  if (event.type === "payment_intent.payment_failed" && intent) {
    const order = await deps.checkout.findOrderByProviderReferenceOrId(
      intent.id,
      intent.metadata["orderId"],
    );

    if (!order) {
      deps.logger.warn("checkout.webhook_order_missing", {
        eventId: event.id,
        type: event.type,
        paymentIntentId: intent.id,
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    const updated = await deps.checkout.recordPaymentFailure({
      providerReference: intent.id,
      failureCode: intent.lastPaymentError?.code ?? null,
      failureMessage:
        intent.lastPaymentError?.message ?? "Your card could not be charged",
      eventCreatedAt: event.createdAt,
      failureFingerprint: intent.lastPaymentError?.fingerprint ?? null,
      now,
    });

    deps.logger.info("checkout.webhook_payment_failed", {
      eventId: event.id,
      orderNumber: order.orderNumber,
      paymentIntentId: intent.id,
      applied: updated,
      failureCode: intent.lastPaymentError?.code ?? null,
    });

    await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
    return { received: true };
  }

  if (event.type === "payment_intent.canceled" && intent) {
    const order = await deps.checkout.findOrderByProviderReferenceOrId(
      intent.id,
      intent.metadata["orderId"],
    );

    if (!order) {
      deps.logger.warn("checkout.webhook_order_missing", {
        eventId: event.id,
        type: event.type,
        paymentIntentId: intent.id,
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    if (order.orderStatus === "PENDING_PAYMENT") {
      const reason = resolveCancelReasonForStripeCanceled(order.expiresAt, now);
      const cancelled = await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason,
        now,
        expectedProviderReference: intent.id,
      });
      deps.logger.info("checkout.webhook_payment_canceled", {
        eventId: event.id,
        orderNumber: order.orderNumber,
        paymentIntentId: intent.id,
        reason,
        cancelled,
      });
    }

    await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
    return { received: true };
  }

  const refund = event.refund;
  if (
    (event.type === "refund.updated" ||
      event.type === "refund.failed" ||
      event.type === "charge.refund.updated") &&
    refund
  ) {
    const match = await deps.checkout.findOrderByRefundIdOrProviderReference(
      refund.id,
      refund.paymentIntentId,
    );

    if (!match) {
      deps.logger.warn("checkout.webhook_order_missing", {
        eventId: event.id,
        type: event.type,
        refundId: refund.id,
        paymentIntentId: refund.paymentIntentId,
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    const matchedPayment = match.order.payments.find(
      (payment) => payment.providerReference === match.providerReference,
    );
    const isEligibleLateSuccessOrder =
      match.order.orderStatus === "CANCELLED" &&
      match.order.paymentStatus !== "PAID" &&
      matchedPayment?.status === "SUCCEEDED";
    const isTrackedRefund =
      matchedPayment !== undefined && matchedPayment.refundId === refund.id;
    const isIdentifiedUntrackedAutoRefund =
      matchedPayment !== undefined &&
      matchedPayment.refundId === null &&
      isAutomaticLateSuccessRefundMetadata(refund.metadata, match.order.id);

    if (
      !matchedPayment ||
      !isEligibleLateSuccessOrder ||
      (!isTrackedRefund && !isIdentifiedUntrackedAutoRefund)
    ) {
      deps.logger.warn("checkout.webhook_refund_ignored", {
        eventId: event.id,
        type: event.type,
        orderNumber: match.order.orderNumber,
        paymentIntentId: match.providerReference,
        refundId: refund.id,
        trackedRefundId: matchedPayment?.refundId ?? null,
        reason: !matchedPayment
          ? "payment_missing"
          : !isEligibleLateSuccessOrder
            ? "order_not_late_refund"
            : "untracked_refund_id",
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    const expectedAmountMinor = toMinorUnits(match.order.totalAmount);
    if (
      !isMatchingFullOrderRefund({
        refundPaymentIntentId: refund.paymentIntentId,
        expectedProviderReference: matchedPayment.providerReference,
        refundAmountMinor: refund.amount,
        expectedAmountMinor,
        refundCurrency: refund.currency,
        expectedCurrency: match.order.currency,
      })
    ) {
      deps.logger.warn("checkout.webhook_refund_ignored", {
        eventId: event.id,
        type: event.type,
        orderNumber: match.order.orderNumber,
        paymentIntentId: matchedPayment.providerReference,
        refundId: refund.id,
        refundPaymentIntentId: refund.paymentIntentId,
        expectedAmountMinor,
        receivedAmountMinor: refund.amount,
        expectedCurrency: match.order.currency,
        receivedCurrency: refund.currency,
        reason: "amount_or_currency_mismatch",
      });
      await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
      return { received: true };
    }

    const refundStatus = mapGatewayRefundStatus(refund.status);
    const updated = await deps.checkout.recordLateSuccessRefundState({
      orderId: match.order.id,
      providerReference: match.providerReference,
      refundId: refund.id,
      refundStatus,
      refundFailureReason: refund.failureReason,
      now: deps.clock.now(),
    });

    if (refundStatus === "FAILED" || refundStatus === "CANCELED") {
      deps.logger.error("checkout.webhook_refund_failed", {
        eventId: event.id,
        type: event.type,
        orderNumber: updated.order.orderNumber,
        paymentIntentId: match.providerReference,
        refundId: refund.id,
        refundStatus,
        failureReason: refund.failureReason,
        applied: updated.applied,
      });
    } else if (refundStatus === "SUCCEEDED") {
      deps.logger.info("checkout.webhook_refund_succeeded", {
        eventId: event.id,
        type: event.type,
        orderNumber: updated.order.orderNumber,
        paymentIntentId: match.providerReference,
        refundId: refund.id,
        applied: updated.applied,
      });
    } else {
      deps.logger.info("checkout.webhook_refund_pending", {
        eventId: event.id,
        type: event.type,
        orderNumber: updated.order.orderNumber,
        paymentIntentId: match.providerReference,
        refundId: refund.id,
        gatewayStatus: refund.status,
        applied: updated.applied,
      });
    }

    await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
    return { received: true };
  }

  deps.logger.info("checkout.webhook_unhandled_event", {
    eventId: event.id,
    type: event.type,
  });
  await deps.checkout.markWebhookEventProcessed(claim.id, deps.clock.now());
  return { received: true };
}
