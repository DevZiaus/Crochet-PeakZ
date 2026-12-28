import {
  projectFulfillmentStepper as projectFulfillmentStepsShared,
  sanitizeTrackingUrl,
  type CheckoutOrderStatusDto,
  type FulfillmentStep as SharedFulfillmentStep,
  type OrderCancelReason,
  type OrderDetailDto,
  type OrderStatus,
  type OrderStatusEventDto,
  type PaymentRefundStatus,
  type PaymentStatus,
} from "@crochet-peakz/shared";

export {
  FULFILLMENT_STAGES,
  isFulfillmentStatus,
  type FulfillmentStage,
  type FulfillmentStepState,
} from "@crochet-peakz/shared";

/** Projected stepper step with ISO string timestamps. */
export type FulfillmentStep = SharedFulfillmentStep;

/** Minimal order status fields used by polling and customer status copy. */
export interface OrderStatusSnapshot {
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  refundStatus: PaymentRefundStatus | null;
  cancelReason: OrderCancelReason | null;
  lastPaymentFailure: { message: string } | null;
}

/** Minimal order fields needed to decide on delivery date visibility. */
export interface OrderDeliveryVisibilityInput {
  digitalOnly: boolean;
  orderStatus: OrderStatus;
  estimatedDeliveryMin: string | null;
  estimatedDeliveryMax: string | null;
}

/**
 * Formats a stored calendar date in UTC so the calendar day never shifts
 * between the server render and the browser.
 */
export function formatOrderDate(value: string | null | undefined): string {
  if (!value) {
    return "";
  }
  const datePart = value.length >= 10 ? value.slice(0, 10) : value;
  const date = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

/**
 * Formats a stored timestamp in UTC on the en-US locale. Using a fixed
 * timezone and locale keeps server rendered HTML and the hydrated browser
 * output identical, so visitors outside UTC see no hydration mismatch.
 */
export function formatOrderTimestamp(value: string | null | undefined): string {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/**
 * Formats a stored timestamp as a UTC calendar date, stable across server and
 * browser renders (hydrated "Placed" dates do not shift by timezone).
 */
export function formatOrderLocalDate(value: string | null | undefined): string {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

/** Returns a trimmed https tracking URL without credentials, or null. */
export function sanitizeTrackingUrlForDisplay(
  value: string | null | undefined,
): string | null {
  return sanitizeTrackingUrl(value);
}

/** Formatting the estimated delivery date window, or null when unavailable. */
export function formatOrderDeliveryWindow(
  min: string | null | undefined,
  max: string | null | undefined,
): string | null {
  const minLabel = formatOrderDate(min);
  const maxLabel = formatOrderDate(max);
  if (!minLabel || !maxLabel) {
    return null;
  }
  if (minLabel === maxLabel) {
    return minLabel;
  }
  return `${minLabel} to ${maxLabel}`;
}

/** Whether a snapshot should keep polling automatically. */
export function shouldAutoPollOrder(order: OrderStatusSnapshot): boolean {
  return (
    (order.orderStatus === "PENDING_PAYMENT" &&
      order.lastPaymentFailure === null) ||
    (order.orderStatus === "CANCELLED" && order.refundStatus === "PENDING")
  );
}

/** Whether the checkout complete page should keep polling before its timeout. */
export function shouldKeepPollingOrder(
  order: OrderStatusSnapshot,
  timedOut: boolean,
): boolean {
  return !timedOut && shouldAutoPollOrder(order);
}

/** Whether an order is cancelled while a late payment refund is still pending. */
export function isPendingRefundOrder(order: OrderStatusSnapshot): boolean {
  return order.orderStatus === "CANCELLED" && order.refundStatus === "PENDING";
}

/** Whether delivery dates should be shown for this order. */
export function shouldShowEstimatedDelivery(
  order: OrderDeliveryVisibilityInput,
): boolean {
  if (order.digitalOnly) {
    return false;
  }
  if (
    order.orderStatus === "PENDING_PAYMENT" ||
    order.orderStatus === "CANCELLED" ||
    order.orderStatus === "REFUNDED"
  ) {
    return false;
  }
  return (
    order.estimatedDeliveryMin !== null && order.estimatedDeliveryMax !== null
  );
}

/** Customer safe cancellation copy shared by order status views. */
export function getCancelledCopy(
  order: Pick<
    OrderStatusSnapshot,
    "paymentStatus" | "refundStatus" | "cancelReason"
  >,
  timedOut = false,
): string {
  if (order.paymentStatus === "REFUNDED") {
    return "Your payment was refunded because an item sold out while you were paying.";
  }
  if (order.refundStatus === "PENDING") {
    return timedOut
      ? "Your refund is still processing. Check back shortly or contact support with your order number."
      : "We're processing your refund because your order could not be confirmed. This page will update shortly.";
  }
  if (order.refundStatus === "FAILED" || order.refundStatus === "CANCELED") {
    return "We could not complete your automatic refund. Please contact support with your order number.";
  }
  if (order.cancelReason === "PAYMENT_MISMATCH") {
    return "Your payment could not be verified automatically. Please contact support with your order number.";
  }
  if (order.cancelReason === "EXPIRED") {
    return "This order expired before payment finished. Your cart still has your items.";
  }
  if (order.cancelReason === "PAYMENT_FAILED") {
    return "Your payment was cancelled. Your cart still has your items.";
  }
  if (order.cancelReason === "REPLACED") {
    return "This order was replaced by a newer checkout.";
  }
  return "This order was cancelled. Your cart still has your items.";
}

/** Visible heading and description for an order status. */
export function getOrderStatusCopy(
  status: OrderStatus,
): { heading: string; description: string } | null {
  switch (status) {
    case "CONFIRMED":
      return {
        heading: "Payment received",
        description:
          "Thank you for your order. Your handmade pieces are confirmed.",
      };
    case "PROCESSING":
      return {
        heading: "Processing your order",
        description: "We are getting your order ready.",
      };
    case "HANDCRAFTING":
      return {
        heading: "Handcrafting your order",
        description: "Your pieces are being made by hand.",
      };
    case "READY_TO_SHIP":
      return {
        heading: "Ready to ship",
        description: "Your order is packed and ready for the courier.",
      };
    case "SHIPPED":
      return {
        heading: "Order shipped",
        description: "Your order is on the way.",
      };
    case "DELIVERED":
      return {
        heading: "Order delivered",
        description: "Your order has arrived.",
      };
    default:
      return null;
  }
}

/** Polite live region announcement for the current order status. */
export function getOrderStatusAnnouncement(
  order: OrderStatusSnapshot,
  timedOut: boolean,
): string {
  if (order.orderStatus === "CANCELLED") {
    return getCancelledCopy(order, timedOut);
  }
  if (order.orderStatus === "REFUNDED") {
    return `Your payment for order ${order.orderNumber} has been refunded.`;
  }
  if (order.orderStatus === "PENDING_PAYMENT") {
    if (order.lastPaymentFailure !== null) {
      const reason =
        order.lastPaymentFailure.message || "Your card could not be charged";
      return `Your payment didn't go through: ${reason}`;
    }
    if (timedOut) {
      return "Still waiting on payment confirmation. Check back shortly or contact support with your order number.";
    }
    return "We're still confirming your payment. This page will update, or check back in a minute.";
  }
  switch (order.orderStatus) {
    case "CONFIRMED":
      return `Payment received for order ${order.orderNumber}.`;
    case "PROCESSING":
      return `Order ${order.orderNumber} is being processed.`;
    case "HANDCRAFTING":
      return `Order ${order.orderNumber} is being handcrafted.`;
    case "READY_TO_SHIP":
      return `Order ${order.orderNumber} is ready to ship.`;
    case "SHIPPED":
      return `Order ${order.orderNumber} has shipped.`;
    case "DELIVERED":
      return `Order ${order.orderNumber} has been delivered.`;
    default:
      return `Order ${order.orderNumber} status updated.`;
  }
}

/**
 * Projects the six stage stepper. Earlier stages are completed even when
 * skipped, the current stage carries the active marker, and each stage shows
 * the earliest recorded event time when one exists.
 */
export function projectFulfillmentSteps(
  orderStatus: OrderStatus,
  events: readonly Pick<OrderStatusEventDto, "status" | "createdAt">[],
): FulfillmentStep[] {
  return projectFulfillmentStepsShared({
    orderStatus,
    events: events.map((event) => ({
      status: event.status,
      createdAt: event.createdAt,
    })),
  });
}

/** Shared order fields rendered by the receipt component. */
export type OrderReceiptData = CheckoutOrderStatusDto | OrderDetailDto;
