import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import { resolveCancelReasonForStripeCanceled } from "../../domain/checkout/index.js";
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
      const latestPayment = order.payments.at(-1);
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
          const updated = await deps.checkout.recordPaymentFailure({
            providerReference: intent.id,
            failureCode: intent.lastPaymentError.code,
            failureMessage: intent.lastPaymentError.message,
            eventCreatedAt: now,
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
  }

  return toOrderStatusDto(order);
}
