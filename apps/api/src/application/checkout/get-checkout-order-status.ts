import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import { orderNotFoundError } from "./errors.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import { toCheckoutOrderStatusDto } from "../orders/order-mappers.js";
import { reconcileOrderForRead } from "../orders/reconcile-order.js";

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
  const found = await deps.checkout.findOrderByNumberWithoutEvents(orderNumber);
  if (!found || found.userId !== userId) {
    throw orderNotFoundError();
  }

  const order = await reconcileOrderForRead(deps, found);
  return toCheckoutOrderStatusDto(order, deps.imageUrls);
}
