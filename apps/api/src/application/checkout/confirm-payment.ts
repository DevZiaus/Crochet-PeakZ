import {
  CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
  isMatchingFullOrderRefund,
  mapGatewayRefundStatus,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import type {
  CheckoutClock,
  CheckoutLogger,
  CheckoutRepository,
  OrderRecord,
  PaymentGateway,
  RefundSnapshot,
} from "./ports.js";

/** Dependencies required by the idempotent payment confirmation use case. */
export interface ConfirmPaymentDependencies {
  checkout: CheckoutRepository;
  gateway: PaymentGateway;
  clock: CheckoutClock;
  logger: CheckoutLogger;
}

/** Input describing a succeeded PaymentIntent observed via webhook, reconcile, or sweep. */
export interface ConfirmPaymentInput {
  orderId: string;
  providerReference: string;
  amountReceivedMinor: number;
  currency: string;
  source: "webhook" | "reconcile" | "sweep";
}

/** Outcome of running `confirmPayment`. */
export type ConfirmPaymentResult =
  | { outcome: "CONFIRMED"; order: OrderRecord; lateReReserved: boolean }
  | {
      outcome: "REFUNDED";
      order: OrderRecord;
      reason: "REPLACED" | "STOCK_UNAVAILABLE";
    }
  | {
      outcome: "REFUND_PENDING";
      order: OrderRecord;
      reason: "REPLACED" | "STOCK_UNAVAILABLE";
      refundId: string;
    }
  | {
      outcome: "REFUND_FAILED";
      order: OrderRecord;
      reason: "REPLACED" | "STOCK_UNAVAILABLE";
      refundId: string;
      failureReason: string | null;
    }
  | { outcome: "NOOP"; order: OrderRecord }
  | { outcome: "MISMATCH"; order: OrderRecord };

/**
 * Single idempotent confirmation use case shared by the Stripe webhook,
 * status read reconcile, and expiry sweep.
 *
 * Verifies amount and currency against the order, confirms `PENDING_PAYMENT`
 * orders, attempts re reservation on `EXPIRED` or `PAYMENT_FAILED` late
 * successes, and issues idempotent refunds (`refund:<paymentIntentId>`) when
 * stock is gone or the order was `REPLACED`.
 */
export async function confirmPayment(
  deps: ConfirmPaymentDependencies,
  input: ConfirmPaymentInput,
): Promise<ConfirmPaymentResult> {
  const existing = await deps.checkout.findOrderById(input.orderId);
  if (!existing) {
    throw new Error(`Order ${input.orderId} disappeared during confirmation`);
  }

  const expectedAmountMinor = toMinorUnits(existing.totalAmount);
  if (
    input.amountReceivedMinor !== expectedAmountMinor ||
    input.currency !== existing.currency
  ) {
    deps.logger.warn("checkout.payment_amount_or_currency_mismatch", {
      orderNumber: existing.orderNumber,
      paymentIntentId: input.providerReference,
      source: input.source,
      expectedAmountMinor,
      receivedAmountMinor: input.amountReceivedMinor,
      expectedCurrency: existing.currency,
      receivedCurrency: input.currency,
    });
    return { outcome: "MISMATCH", order: existing };
  }

  const now = deps.clock.now();
  const txResult = await deps.checkout.confirmOrderPayment({
    orderId: existing.id,
    providerReference: input.providerReference,
    now,
  });

  if (txResult.outcome === "CONFIRMED") {
    deps.logger.info("checkout.order_confirmed", {
      orderNumber: txResult.order.orderNumber,
      paymentIntentId: input.providerReference,
      source: input.source,
      lateReReserved: txResult.lateReReserved,
    });
    return {
      outcome: "CONFIRMED",
      order: txResult.order,
      lateReReserved: txResult.lateReReserved,
    };
  }

  if (txResult.outcome === "NEEDS_REFUND") {
    const existingPayment = txResult.order.payments.find(
      (payment) => payment.providerReference === input.providerReference,
    );
    const idempotencyKey = `refund:${input.providerReference}`;
    const refund: RefundSnapshot = existingPayment?.refundId
      ? await deps.gateway.retrieveRefund(existingPayment.refundId)
      : await deps.gateway.refundPaymentIntent(
          input.providerReference,
          idempotencyKey,
          {
            checkoutRefundSource: CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
            orderId: txResult.order.id,
            orderNumber: txResult.order.orderNumber,
          },
        );
    if (
      (existingPayment?.refundId && refund.id !== existingPayment.refundId) ||
      !isMatchingFullOrderRefund({
        refundPaymentIntentId: refund.paymentIntentId,
        expectedProviderReference: input.providerReference,
        refundAmountMinor: refund.amount,
        expectedAmountMinor,
        refundCurrency: refund.currency,
        expectedCurrency: txResult.order.currency,
      })
    ) {
      const failureReason = "refund_amount_or_currency_mismatch";
      const persistedRefundId = existingPayment?.refundId ?? refund.id;
      const persisted = await deps.checkout.recordLateSuccessRefundState({
        orderId: txResult.order.id,
        providerReference: input.providerReference,
        refundId: persistedRefundId,
        refundStatus: "FAILED",
        refundFailureReason: failureReason,
        now: deps.clock.now(),
      });
      deps.logger.error("checkout.late_success_refund_mismatch", {
        orderNumber: persisted.order.orderNumber,
        paymentIntentId: input.providerReference,
        trackedRefundId: existingPayment?.refundId ?? null,
        refundId: refund.id,
        refundPaymentIntentId: refund.paymentIntentId,
        expectedAmountMinor,
        receivedAmountMinor: refund.amount,
        expectedCurrency: txResult.order.currency,
        receivedCurrency: refund.currency,
        reason: txResult.reason,
        source: input.source,
        applied: persisted.applied,
      });
      return {
        outcome: "REFUND_FAILED",
        order: persisted.order,
        reason: txResult.reason,
        refundId: persistedRefundId,
        failureReason,
      };
    }

    const refundStatus = mapGatewayRefundStatus(refund.status);
    const persisted = await deps.checkout.recordLateSuccessRefundState({
      orderId: txResult.order.id,
      providerReference: input.providerReference,
      refundId: refund.id,
      refundStatus,
      refundFailureReason: refund.failureReason,
      now: deps.clock.now(),
    });

    if (refundStatus === "SUCCEEDED") {
      deps.logger.warn("checkout.late_success_refunded", {
        orderNumber: persisted.order.orderNumber,
        paymentIntentId: input.providerReference,
        refundId: refund.id,
        reason: txResult.reason,
        source: input.source,
      });
      return {
        outcome: "REFUNDED",
        order: persisted.order,
        reason: txResult.reason,
      };
    }

    if (refundStatus === "PENDING") {
      deps.logger.warn("checkout.late_success_refund_pending", {
        orderNumber: persisted.order.orderNumber,
        paymentIntentId: input.providerReference,
        refundId: refund.id,
        gatewayStatus: refund.status,
        reason: txResult.reason,
        source: input.source,
      });
      return {
        outcome: "REFUND_PENDING",
        order: persisted.order,
        reason: txResult.reason,
        refundId: refund.id,
      };
    }

    deps.logger.error("checkout.late_success_refund_failed", {
      orderNumber: persisted.order.orderNumber,
      paymentIntentId: input.providerReference,
      refundId: refund.id,
      refundStatus,
      failureReason: refund.failureReason,
      reason: txResult.reason,
      source: input.source,
    });
    return {
      outcome: "REFUND_FAILED",
      order: persisted.order,
      reason: txResult.reason,
      refundId: refund.id,
      failureReason: refund.failureReason,
    };
  }

  return { outcome: "NOOP", order: txResult.order };
}
