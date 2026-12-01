import type { CheckoutCurrency } from "../../domain/checkout/index.js";
import { toMinorUnits } from "../../domain/checkout/index.js";
import type {
  CheckoutClock,
  CheckoutLogger,
  CheckoutRepository,
  OrderRecord,
  PaymentGateway,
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
  currency: CheckoutCurrency;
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
    const idempotencyKey = `refund:${input.providerReference}`;
    const refund = await deps.gateway.refundPaymentIntent(
      input.providerReference,
      idempotencyKey,
    );
    await deps.checkout.markOrderRefundedAfterLateSuccess({
      orderId: txResult.order.id,
      providerReference: input.providerReference,
    });
    deps.logger.warn("checkout.late_success_refunded", {
      orderNumber: txResult.order.orderNumber,
      paymentIntentId: input.providerReference,
      refundId: refund.refundId,
      reason: txResult.reason,
      source: input.source,
    });
    const refreshed =
      (await deps.checkout.findOrderById(txResult.order.id)) ?? txResult.order;
    return {
      outcome: "REFUNDED",
      order: refreshed,
      reason: txResult.reason,
    };
  }

  return { outcome: "NOOP", order: txResult.order };
}
