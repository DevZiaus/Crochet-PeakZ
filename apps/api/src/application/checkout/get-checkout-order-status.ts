import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import {
  isMatchingFullOrderRefund,
  mapGatewayRefundStatus,
  resolveCancelReasonForStripeCanceled,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import { confirmPayment } from "./confirm-payment.js";
import { orderNotFoundError } from "./errors.js";
import { expireSingleOrder } from "./expire-orders.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import type { OrderRecord } from "./ports.js";

function toOrderStatusDto(order: OrderRecord): CheckoutOrderStatusDto {
  let lastPaymentFailure: CheckoutOrderStatusDto["lastPaymentFailure"] = null;
  if (order.orderStatus === "PENDING_PAYMENT") {
    const failedPayment = [...order.payments]
      .reverse()
      .find((payment) => payment.status === "FAILED");
    if (failedPayment) {
      lastPaymentFailure = {
        code: failedPayment.failureCode,
        message:
          failedPayment.failureMessage || "Your card could not be charged",
      };
    }
  }

  const latestRefundPayment = [...order.payments]
    .reverse()
    .find((payment) => payment.refundStatus !== null);

  return {
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    currency: order.currency,
    subtotal: order.subtotalAmount,
    shipping: order.shippingAmount,
    total: order.totalAmount,
    items: order.items.map((item) => ({
      productTitle: item.productTitle,
      variantDescription: item.variantDescription,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      totalPrice: item.totalPrice,
    })),
    lastPaymentFailure,
    cancelReason: order.cancelReason,
    refundStatus: latestRefundPayment?.refundStatus ?? null,
    createdAt: order.createdAt.toISOString(),
  };
}

/**
 * Reads an order's checkout status for its owner (404 when missing or owned by
 * someone else), lazily expiring past due pending orders and reconciling live
 * Stripe PaymentIntent status (`succeeded`, `requires_payment_method`, `canceled`).
 */
export async function getCheckoutOrderStatus(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  orderNumber: string,
): Promise<CheckoutOrderStatusDto> {
  let order = await deps.checkout.findOrderByNumber(orderNumber);
  if (!order || order.userId !== userId) {
    throw orderNotFoundError();
  }

  if (order.orderStatus === "PENDING_PAYMENT") {
    const now = deps.clock.now();

    if (
      order.expiresAt !== null &&
      order.expiresAt.getTime() <= now.getTime()
    ) {
      try {
        await expireSingleOrder(deps, order.id);
        order = (await deps.checkout.findOrderById(order.id)) ?? order;
      } catch (error) {
        deps.logger.warn("checkout.status_lazy_expiry_failed", {
          orderNumber: order.orderNumber,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (order.payments.length > 0 && deps.gateway.mode !== "disabled") {
      const latestPayment =
        [...order.payments]
          .reverse()
          .find((payment) => payment.status !== "CANCELLED") ??
        order.payments.at(-1);
      if (!latestPayment) {
        return toOrderStatusDto(order);
      }
      try {
        const intent = await deps.gateway.retrievePaymentIntent(
          latestPayment.providerReference,
        );

        if (intent.status === "succeeded") {
          await confirmPayment(deps, {
            orderId: order.id,
            providerReference: intent.id,
            amountReceivedMinor: intent.amountReceived,
            currency: intent.currency,
            source: "reconcile",
          });
          order = (await deps.checkout.findOrderById(order.id)) ?? order;
        } else if (
          intent.status === "requires_payment_method" &&
          intent.lastPaymentError
        ) {
          // Stripe keeps `last_payment_error` from the previous attempt after a
          // retry resets the intent to `requires_payment_method`. The payment row
          // stores the fingerprint of the decline that retry cleared, so the
          // error is only stale when its fingerprint matches. Any other error is
          // a fresh decline and must be recorded even if the failure webhook is
          // delayed or missed.
          const currentFingerprint = intent.lastPaymentError.fingerprint;
          const alreadyRecorded =
            currentFingerprint !== null
              ? latestPayment.failureFingerprint === currentFingerprint
              : latestPayment.status === "FAILED" &&
                latestPayment.failureCode === intent.lastPaymentError.code &&
                latestPayment.failureMessage ===
                  intent.lastPaymentError.message;
          if (alreadyRecorded) {
            return toOrderStatusDto(order);
          }
          const updated = await deps.checkout.recordPaymentFailure({
            providerReference: intent.id,
            failureCode: intent.lastPaymentError.code,
            failureMessage: intent.lastPaymentError.message,
            eventCreatedAt: now,
            failureFingerprint: currentFingerprint,
            now,
          });
          if (updated) {
            deps.logger.info("checkout.reconcile_payment_failed", {
              orderNumber: order.orderNumber,
              paymentIntentId: intent.id,
              failureCode: intent.lastPaymentError.code,
            });
            order = (await deps.checkout.findOrderById(order.id)) ?? order;
          }
        } else if (intent.status === "canceled") {
          const reason = resolveCancelReasonForStripeCanceled(
            order.expiresAt,
            now,
          );
          const cancelled =
            await deps.checkout.cancelPendingOrderAndReleaseStock({
              orderId: order.id,
              reason,
              now,
              expectedProviderReference: intent.id,
            });
          if (cancelled) {
            deps.logger.info("checkout.reconcile_payment_canceled", {
              orderNumber: order.orderNumber,
              paymentIntentId: intent.id,
              reason,
            });
            order = (await deps.checkout.findOrderById(order.id)) ?? order;
          }
        }
      } catch (error) {
        deps.logger.warn("checkout.status_reconcile_failed", {
          orderNumber: order.orderNumber,
          paymentIntentId: latestPayment.providerReference,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } else if (
    order.orderStatus === "CANCELLED" &&
    order.paymentStatus === "UNPAID" &&
    deps.gateway.mode !== "disabled"
  ) {
    const pendingRefundPayment = [...order.payments]
      .reverse()
      .find(
        (payment) =>
          payment.status === "SUCCEEDED" &&
          payment.refundId !== null &&
          payment.refundStatus === "PENDING",
      );
    if (pendingRefundPayment?.refundId) {
      try {
        const refund = await deps.gateway.retrieveRefund(
          pendingRefundPayment.refundId,
        );
        const expectedAmountMinor = toMinorUnits(order.totalAmount);
        if (
          refund.id !== pendingRefundPayment.refundId ||
          !isMatchingFullOrderRefund({
            refundPaymentIntentId: refund.paymentIntentId,
            expectedProviderReference: pendingRefundPayment.providerReference,
            refundAmountMinor: refund.amount,
            expectedAmountMinor,
            refundCurrency: refund.currency,
            expectedCurrency: order.currency,
          })
        ) {
          const updated = await deps.checkout.recordLateSuccessRefundState({
            orderId: order.id,
            providerReference: pendingRefundPayment.providerReference,
            refundId: pendingRefundPayment.refundId,
            refundStatus: "FAILED",
            refundFailureReason: "refund_amount_or_currency_mismatch",
            now: deps.clock.now(),
          });
          order = updated.order;
          deps.logger.error("checkout.reconcile_refund_mismatch", {
            orderNumber: order.orderNumber,
            paymentIntentId: pendingRefundPayment.providerReference,
            trackedRefundId: pendingRefundPayment.refundId,
            refundId: refund.id,
            refundPaymentIntentId: refund.paymentIntentId,
            expectedAmountMinor,
            receivedAmountMinor: refund.amount,
            expectedCurrency: order.currency,
            receivedCurrency: refund.currency,
            applied: updated.applied,
          });
        } else {
          const refundStatus = mapGatewayRefundStatus(refund.status);
          const updated = await deps.checkout.recordLateSuccessRefundState({
            orderId: order.id,
            providerReference: pendingRefundPayment.providerReference,
            refundId: refund.id,
            refundStatus,
            refundFailureReason: refund.failureReason,
            now: deps.clock.now(),
          });
          order = updated.order;
          if (refundStatus === "FAILED" || refundStatus === "CANCELED") {
            deps.logger.error("checkout.reconcile_refund_failed", {
              orderNumber: order.orderNumber,
              paymentIntentId: pendingRefundPayment.providerReference,
              refundId: refund.id,
              refundStatus,
              failureReason: refund.failureReason,
            });
          } else if (refundStatus === "SUCCEEDED") {
            deps.logger.info("checkout.reconcile_refund_succeeded", {
              orderNumber: order.orderNumber,
              paymentIntentId: pendingRefundPayment.providerReference,
              refundId: refund.id,
            });
          }
        }
      } catch (error) {
        deps.logger.warn("checkout.status_refund_reconcile_failed", {
          orderNumber: order.orderNumber,
          refundId: pendingRefundPayment.refundId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return toOrderStatusDto(order);
}
