/** Supported checkout currencies. */
export type CheckoutCurrency = "BDT" | "USD";

/** Order lifecycle statuses referenced by checkout transition rules. */
export type CheckoutOrderStatus =
  | "PENDING_PAYMENT"
  | "CONFIRMED"
  | "PROCESSING"
  | "HANDCRAFTING"
  | "READY_TO_SHIP"
  | "SHIPPED"
  | "DELIVERED"
  | "CANCELLED"
  | "REFUNDED";

/** Order payment statuses referenced by checkout transition rules. */
export type CheckoutPaymentStatus = "UNPAID" | "PAID" | "FAILED" | "REFUNDED";

/** Reason an order was cancelled before fulfillment. */
export type CheckoutCancelReason =
  "EXPIRED" | "REPLACED" | "PAYMENT_FAILED" | "PAYMENT_MISMATCH";

/** Individual payment gateway attempt status. */
export type CheckoutPaymentAttemptStatus =
  "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

/** Lifecycle status of a refund issued against a succeeded payment attempt. */
export type CheckoutPaymentRefundStatus =
  "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELED";

/** Normalized refund status values returned by the payment gateway. */
export type CheckoutGatewayRefundStatus =
  "pending" | "requires_action" | "succeeded" | "failed" | "canceled";

/** Cart line status relevant to checkout totals. */
export type CheckoutLineStatus =
  "OK" | "LOWERED" | "OUT_OF_STOCK" | "UNAVAILABLE";

/** Minutes a PENDING_PAYMENT order reserves stock before expiring. */
export const CHECKOUT_HOLD_MINUTES = 30;

/** Milliseconds a PENDING_PAYMENT order reserves stock before expiring. */
export const CHECKOUT_HOLD_MS = CHECKOUT_HOLD_MINUTES * 60 * 1000;

/** Milliseconds to push `expiresAt` forward when Stripe reports `processing`. */
export const CHECKOUT_PROCESSING_DEFER_MS = 5 * 60 * 1000;

/** Maximum time (24 hours) a `processing` PaymentIntent can extend an order hold. */
export const CHECKOUT_MAX_PROCESSING_HOLD_MS = 24 * 60 * 60 * 1000;

/** Metadata marker written on automatic full late success refunds created by checkout. */
export const CHECKOUT_LATE_SUCCESS_REFUND_SOURCE = "late_success_auto";

/** Inputs required to confirm a gateway refund matches an order's PaymentIntent, amount, and currency. */
export interface FullOrderRefundMatchInput {
  refundPaymentIntentId: string | null;
  expectedProviderReference: string;
  refundAmountMinor: number | null;
  expectedAmountMinor: number;
  refundCurrency: string | null;
  expectedCurrency: CheckoutCurrency;
}

/** Minimal shipping zone projection used by pure shipping selection rules. */
export interface ShippingZoneSnapshot {
  id: string;
  name: string;
  countries: readonly string[];
  baseRateBdt: number;
  baseRateUsd: number;
  isActive: boolean;
  createdAt: Date;
}

/** Selected shipping zone and flat rate amount in the active currency. */
export interface SelectedShippingZone {
  id: string;
  name: string;
  amount: number;
  amountMinor: number;
}

/** Line entry included in canonical checkout fingerprinting. */
export interface CheckoutFingerprintLine {
  variantId: string;
  quantity: number;
  unitPriceMinor: number;
}

/** Address fields included in canonical checkout fingerprinting. */
export interface CheckoutFingerprintAddress {
  fullName: string;
  phone: string;
  streetAddress: string;
  city: string;
  stateDivision: string | null;
  postalCode: string | null;
  countryCode: string;
}

/** Full input for computing an order's canonical checkout fingerprint. */
export interface CheckoutFingerprintInput {
  currency: CheckoutCurrency;
  lines: readonly CheckoutFingerprintLine[];
  shippingMinor: number;
  address: CheckoutFingerprintAddress;
}

/** Minimal cart line fields required for domain total calculation. */
export interface CheckoutTotalsLineInput {
  status: CheckoutLineStatus;
  unitPriceBdt: number | null;
  unitPriceUsd: number | null;
  quantity: number;
}

/** Calculated checkout totals in both major and integer minor units. */
export interface CheckoutDomainTotals {
  subtotal: number;
  subtotalMinor: number;
  shipping: number | null;
  shippingMinor: number | null;
  total: number | null;
  totalMinor: number | null;
}

/** Variant quantity pair used for sorted stock updates. */
export interface VariantQuantity {
  variantId: string;
  quantity: number;
}

/** Net stock change for a variant (`delta > 0` reserves, `delta < 0` releases). */
export interface VariantStockDelta {
  variantId: string;
  delta: number;
}

/** Outcome of classifying a `payment_intent.succeeded` event against an order's state. */
export type LatePaymentSuccessAction =
  | "CONFIRM_PENDING"
  | "RE_RESERVE_AND_CONFIRM"
  | "REFUND_REPLACED"
  | "RESUME_REFUND"
  | "NOOP";
