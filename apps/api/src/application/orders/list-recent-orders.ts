import type { OrderListResponse } from "@crochet-peakz/shared";
import type { CheckoutUseCaseDependencies } from "../checkout/get-checkout.js";
import { toOrderSummaryDto } from "./order-mappers.js";

/** Maximum number of orders returned in the recent orders list. */
export const RECENT_ORDERS_LIMIT = 10;

/**
 * Lists the authenticated user's latest non replaced orders. Only the user's
 * own orders are returned, including when the user has the ADMIN role.
 */
export async function listRecentOrders(
  deps: CheckoutUseCaseDependencies,
  userId: string,
): Promise<OrderListResponse> {
  const orders = await deps.checkout.listRecentOrdersByUser(
    userId,
    RECENT_ORDERS_LIMIT,
  );
  return { orders: orders.map(toOrderSummaryDto) };
}
