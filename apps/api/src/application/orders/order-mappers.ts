import {
  orderAddressSchema,
  type CheckoutOrderStatusDto,
  type OrderAddress,
  type OrderDetailDto,
  type OrderLineItemDto,
  type OrderSummaryDto,
} from "@crochet-peakz/shared";
import { isVisibleProduct } from "../../domain/catalog/rules.js";
import type { ImageUrlResolver } from "../../domain/ports/image-url-resolver.js";
import { sanitizeTrackingUrl } from "../../domain/orders/index.js";
import type {
  OrderItemRecord,
  OrderRecord,
  OrderSummaryRecord,
} from "../checkout/ports.js";

/** Serializes a stored calendar date as YYYY-MM-DD without timezone shifts. */
export function toIsoDateOnly(date: Date | null): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

/** Builds a line item DTO with resolved thumbnail and visible product link. */
export function toOrderLineItemDto(
  item: OrderItemRecord,
  imageUrls: ImageUrlResolver,
): OrderLineItemDto {
  const visibleSlug =
    item.product && isVisibleProduct(item.product) ? item.product.slug : null;
  const imageUrl = imageUrls.resolve(
    item.imageKey ?? item.product?.primaryImageUrl ?? null,
  );
  return {
    productTitle: item.productTitle,
    variantDescription: item.variantDescription,
    quantity: item.quantity,
    unitPrice: item.unitPrice.toFixed(2),
    totalPrice: item.totalPrice.toFixed(2),
    isDigital: item.isDigital,
    imageUrl,
    productSlug: visibleSlug,
  };
}

/** Returns the stored shipping address, or null for digital only or invalid data. */
export function resolveShippingAddress(
  order: OrderRecord,
): OrderAddress | null {
  if (order.digitalOnly) {
    return null;
  }
  const parsed = orderAddressSchema.safeParse(order.shippingAddress);
  return parsed.success ? parsed.data : null;
}

/** Derives the shared last payment failure and refund fields from Payment rows. */
export function derivePaymentSummary(order: OrderRecord): {
  lastPaymentFailure: { code: string | null; message: string } | null;
  refundStatus: OrderRecord["payments"][number]["refundStatus"];
} {
  let lastPaymentFailure: { code: string | null; message: string } | null =
    null;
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
    lastPaymentFailure,
    refundStatus: latestRefundPayment?.refundStatus ?? null,
  };
}

/** Maps an order to the upgraded checkout order status DTO. */
export function toCheckoutOrderStatusDto(
  order: OrderRecord,
  imageUrls: ImageUrlResolver,
): CheckoutOrderStatusDto {
  const { lastPaymentFailure, refundStatus } = derivePaymentSummary(order);
  return {
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    paymentGateway: order.paymentGateway,
    currency: order.currency,
    subtotal: order.subtotalAmount,
    shipping: order.shippingAmount,
    discount: order.discountAmount,
    total: order.totalAmount,
    items: order.items.map((item) => toOrderLineItemDto(item, imageUrls)),
    lastPaymentFailure,
    cancelReason: order.cancelReason,
    refundStatus,
    shippingAddress: resolveShippingAddress(order),
    notes: order.notes,
    digitalOnly: order.digitalOnly,
    paidAt: order.paidAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    estimatedDeliveryMin: toIsoDateOnly(order.estimatedDeliveryMin),
    estimatedDeliveryMax: toIsoDateOnly(order.estimatedDeliveryMax),
    createdAt: order.createdAt.toISOString(),
  };
}

/** Maps an order to its tracking detail DTO for the requesting user. */
export function toOrderDetailDto(
  order: OrderRecord,
  requestingUserId: string,
  imageUrls: ImageUrlResolver,
): OrderDetailDto {
  const { lastPaymentFailure, refundStatus } = derivePaymentSummary(order);
  return {
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    paymentGateway: order.paymentGateway,
    currency: order.currency,
    subtotal: order.subtotalAmount,
    shipping: order.shippingAmount,
    discount: order.discountAmount,
    total: order.totalAmount,
    digitalOnly: order.digitalOnly,
    isOwner: order.userId === requestingUserId,
    shippingAddress: resolveShippingAddress(order),
    notes: order.notes,
    createdAt: order.createdAt.toISOString(),
    paidAt: order.paidAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    cancelReason: order.cancelReason,
    lastPaymentFailure,
    refundStatus,
    estimatedDeliveryMin: toIsoDateOnly(order.estimatedDeliveryMin),
    estimatedDeliveryMax: toIsoDateOnly(order.estimatedDeliveryMax),
    courierName: order.courierName,
    trackingNumber: order.trackingNumber,
    trackingUrl: sanitizeTrackingUrl(order.trackingUrl),
    items: order.items.map((item) => toOrderLineItemDto(item, imageUrls)),
    statusEvents: order.statusEvents.map((event) => ({
      status: event.status,
      note: event.note,
      createdAt: event.createdAt.toISOString(),
    })),
  };
}

/** Maps a lean order summary row to the recent orders summary DTO. */
export function toOrderSummaryDto(order: OrderSummaryRecord): OrderSummaryDto {
  return {
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentStatus: order.paymentStatus,
    currency: order.currency,
    total: order.totalAmount,
    itemCount: order.itemCount,
    createdAt: order.createdAt.toISOString(),
    estimatedDeliveryMin: toIsoDateOnly(order.estimatedDeliveryMin),
    estimatedDeliveryMax: toIsoDateOnly(order.estimatedDeliveryMax),
  };
}
