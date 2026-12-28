import {
  normalizedOrderNumberSchema,
  type OrderDetailDto,
} from "@crochet-peakz/shared";
import type { UserRole } from "@crochet-peakz/shared";
import {
  invalidOrderNumberError,
  orderNotFoundError,
} from "../checkout/errors.js";
import type { CheckoutUseCaseDependencies } from "../checkout/get-checkout.js";
import { toOrderDetailDto } from "./order-mappers.js";
import { reconcileOrderForRead } from "./reconcile-order.js";

/**
 * Reads one order's tracking detail. Customers see only their own orders and
 * receive an identical 404 for missing or foreign orders; admins may inspect
 * any valid order with `isOwner` computed for the signed in viewer.
 */
export async function getOrderDetail(
  deps: CheckoutUseCaseDependencies,
  viewer: { userId: string; role: UserRole },
  rawOrderNumber: string,
): Promise<OrderDetailDto> {
  const parsed = normalizedOrderNumberSchema.safeParse(rawOrderNumber);
  if (!parsed.success) {
    throw invalidOrderNumberError();
  }

  const found = await deps.checkout.findOrderByNumber(parsed.data);
  if (!found) {
    throw orderNotFoundError();
  }
  if (viewer.role !== "ADMIN" && found.userId !== viewer.userId) {
    throw orderNotFoundError();
  }

  const reconciled = await reconcileOrderForRead(deps, found);
  const withEvents =
    reconciled.statusEvents.length > 0
      ? reconciled
      : ((await deps.checkout.findOrderByIdWithEvents(reconciled.id)) ??
        reconciled);
  return toOrderDetailDto(withEvents, viewer.userId, deps.imageUrls);
}
