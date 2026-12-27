import type {
  OrderCancelReason,
  OrderStatus,
  PaymentGateway,
  PaymentRefundStatus,
  PaymentStatus,
} from "../types/index.js";

/** Human readable labels for every order status. */
export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING_PAYMENT: "Pending payment",
  CONFIRMED: "Confirmed",
  PROCESSING: "Processing",
  HANDCRAFTING: "Handcrafting",
  READY_TO_SHIP: "Ready to ship",
  SHIPPED: "Shipped",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
  REFUNDED: "Refunded",
};

/** Customer safe messages for every cancellation reason. */
export const ORDER_CANCEL_REASON_MESSAGES: Record<OrderCancelReason, string> = {
  EXPIRED: "payment window expired",
  PAYMENT_FAILED: "payment did not go through",
  PAYMENT_MISMATCH: "payment verification failed",
  REPLACED: "replaced by a newer checkout attempt",
};

/** Alias kept explicit for callers reading customer facing cancel notes. */
export const ORDER_CANCEL_REASON_LABELS = ORDER_CANCEL_REASON_MESSAGES;

/** Human readable labels for stored payment gateways. */
export const PAYMENT_GATEWAY_LABELS: Record<PaymentGateway, string> = {
  STRIPE: "Card (Stripe)",
  PAYPAL: "PayPal",
  SSLCOMMERZ: "SSLCommerz",
  CASH_ON_DELIVERY: "Cash on Delivery",
};

/** Human readable labels for stored payment statuses. */
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  PAID: "Paid",
  UNPAID: "Pending payment",
  FAILED: "Payment failed",
  REFUNDED: "Refunded",
};

/** Fixed customer safe refund banner copy keyed by refund state. */
export const ORDER_REFUND_BANNER_MESSAGES: Record<PaymentRefundStatus, string> =
  {
    PENDING: "Your refund is in progress.",
    SUCCEEDED: "Your refund has been issued.",
    FAILED:
      "Your refund needs support assistance. Contact support with your order number.",
    CANCELED:
      "Your refund needs support assistance. Contact support with your order number.",
  };

/** Trims surrounding whitespace and uppercases a customer entered order number. */
export function normalizeOrderNumber(value: string): string {
  return value.trim().toUpperCase();
}
