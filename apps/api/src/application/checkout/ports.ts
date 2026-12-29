import type {
  CurrencyCode,
  OrderAddress,
  OrderCancelReason,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentGateway as PaymentGatewayCode,
  PaymentMode,
  PaymentRefundStatus,
  PaymentStatus,
} from "@crochet-peakz/shared";
import type {
  CheckoutCurrency,
  CheckoutGatewayRefundStatus,
  ShippingZoneSnapshot,
  VariantQuantity,
} from "../../domain/checkout/index.js";
import type {
  CartCatalogLookup,
  CartLineInput,
} from "../../domain/cart/types.js";

/** Normalized Stripe PaymentIntent status values observed by checkout use cases. */
export type PaymentIntentStatus =
  | "requires_payment_method"
  | "requires_confirmation"
  | "requires_action"
  | "processing"
  | "requires_capture"
  | "canceled"
  | "succeeded";

/** Normalized snapshot of a Stripe PaymentIntent (free of SDK types). */
export interface PaymentIntentSnapshot {
  id: string;
  clientSecret: string | null;
  status: PaymentIntentStatus;
  amount: number;
  amountReceived: number;
  currency: string;
  metadata: Record<string, string>;
  lastPaymentError: {
    code: string | null;
    message: string;
    /** Stripe charge ID for the failed attempt, when present. */
    chargeId: string | null;
    /**
     * Stable fingerprint of the failed attempt. Used to tell a fresh decline
     * after a retry apart from one already cleared.
     */
    fingerprint: string | null;
  } | null;
}

/** Parameters required to open a PaymentIntent at the gateway. */
export interface CreatePaymentIntentInput {
  amountMinor: number;
  currency: CheckoutCurrency;
  paymentMethodTypes: readonly ("card" | "link")[];
  receiptEmail: string;
  metadata: {
    orderId: string;
    orderNumber: string;
    userId: string;
  };
  idempotencyKey: string;
}

/** Normalized snapshot of a Stripe Refund (free of SDK types). */
export interface RefundSnapshot {
  id: string;
  paymentIntentId: string | null;
  amount: number | null;
  currency: string | null;
  status: CheckoutGatewayRefundStatus;
  failureReason: string | null;
  metadata: Record<string, string>;
}

/** Verified inbound webhook event decoded by the payment gateway adapter. */
export interface VerifiedWebhookEvent {
  id: string;
  type: string;
  createdAt: Date;
  paymentIntent: PaymentIntentSnapshot | null;
  refund: RefundSnapshot | null;
}

/** Options controlling optional follow up work during PaymentIntent cancellation. */
export interface CancelPaymentIntentOptions {
  /**
   * Returns true while graceful shutdown is draining. Adapters may skip nested
   * follow up provider requests when set so a sweep can stop within its budget.
   */
  shouldStop?: () => boolean;
}

/** Port implemented by Stripe, disabled, and test fake payment gateways. */
export interface PaymentGateway {
  readonly mode: PaymentMode;
  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentSnapshot>;
  retrievePaymentIntent(
    providerReference: string,
  ): Promise<PaymentIntentSnapshot>;
  cancelPaymentIntent(
    providerReference: string,
    options?: CancelPaymentIntentOptions,
  ): Promise<PaymentIntentSnapshot>;
  refundPaymentIntent(
    providerReference: string,
    idempotencyKey: string,
    metadata?: Record<string, string>,
  ): Promise<RefundSnapshot>;
  retrieveRefund(refundId: string): Promise<RefundSnapshot>;
  verifyWebhookEvent(
    rawBody: Buffer,
    signatureHeader: string,
  ): VerifiedWebhookEvent;
}

/** Customer profile snapshot needed for checkout context and gates. */
export interface CheckoutUserSnapshot {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  emailVerified: boolean;
}

/** Conditional silent cart quantity lowering derived from a checkout read. */
export interface LoweredCartItemUpdate {
  variantId: string;
  previousQuantity: number;
  quantity: number;
}

/** Persisted Payment row projection used across checkout use cases. */
export interface PaymentRecord {
  id: string;
  orderId: string;
  providerReference: string;
  amount: number;
  currency: CurrencyCode;
  status: PaymentAttemptStatus;
  failureCode: string | null;
  failureMessage: string | null;
  lastStripeEventCreatedAt: Date | null;
  failureFingerprint: string | null;
  refundId: string | null;
  refundStatus: PaymentRefundStatus | null;
  refundFailureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Joined product snapshot used to resolve current visibility and thumbnails. */
export interface OrderItemProductRecord {
  slug: string;
  isActive: boolean;
  deletedAt: Date | null;
  leadTimeDays: number;
  primaryImageUrl: string | null;
}

/** Persisted OrderItem projection. */
export interface OrderItemRecord {
  id: string;
  productId: string;
  variantId: string | null;
  productTitle: string;
  productSlug: string | null;
  variantDescription: string | null;
  imageKey: string | null;
  unitPrice: number;
  quantity: number;
  totalPrice: number;
  isDigital: boolean;
  product: OrderItemProductRecord | null;
}

/** Persisted OrderStatusEvent projection. */
export interface OrderStatusEventRecord {
  id: string;
  status: OrderStatus;
  note: string | null;
  createdAt: Date;
}

/** Lean Order projection consumed by the recent orders summary list. */
export interface OrderSummaryRecord {
  orderNumber: string;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  currency: CurrencyCode;
  totalAmount: number;
  itemCount: number;
  createdAt: Date;
  estimatedDeliveryMin: Date | null;
  estimatedDeliveryMax: Date | null;
}

/** Persisted Order projection with its items, events, and payment attempts. */
export interface OrderRecord {
  id: string;
  orderNumber: string;
  userId: string;
  currency: CurrencyCode;
  subtotalAmount: number;
  shippingAmount: number;
  discountAmount: number;
  totalAmount: number;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentGateway: PaymentGatewayCode;
  transactionId: string | null;
  shippingAddress: unknown;
  billingAddress: unknown;
  digitalOnly: boolean;
  notes: string | null;
  expiresAt: Date | null;
  checkoutFingerprint: string | null;
  paidAt: Date | null;
  estimatedDeliveryMin: Date | null;
  estimatedDeliveryMax: Date | null;
  cancelledAt: Date | null;
  cancelReason: OrderCancelReason | null;
  courierName: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
  items: OrderItemRecord[];
  payments: PaymentRecord[];
  statusEvents: OrderStatusEventRecord[];
}

/** Snapshot loaded inside or outside the customer's locked cart context. */
export interface CheckoutCartContext {
  cartId: string | null;
  cartUpdatedAt: Date | null;
  cartLines: CartLineInput[];
  catalog: CartCatalogLookup;
  activePendingOrder: OrderRecord | null;
  shippingZones: ShippingZoneSnapshot[];
}

/** Input for creating a new `Order` + `OrderItem` rows inside a locked cart tx. */
export interface CreatePendingOrderDbInput {
  userId: string;
  currency: CurrencyCode;
  subtotalAmount: number;
  shippingAmount: number;
  totalAmount: number;
  shippingAddress: OrderAddress;
  notes: string | null;
  expiresAt: Date;
  checkoutFingerprint: string;
  items: {
    productId: string;
    variantId: string;
    productTitle: string;
    variantDescription: string | null;
    unitPrice: number;
    quantity: number;
    totalPrice: number;
  }[];
  now: Date;
}

/** Result of attempting to commit a new or replacement order inside a locked cart tx. */
export type CommitOrderTxResult =
  | { status: "CREATED"; order: OrderRecord }
  | { status: "INSUFFICIENT_STOCK" }
  | { status: "NEEDS_STRIPE_CANCEL" }
  | { status: "REPLACE_CONFLICT" };

/** Result of atomically recording a newly created PaymentIntent under the order row lock. */
export type RecordPaymentAttemptIfPendingResult =
  | { outcome: "RECORDED"; payment: PaymentRecord }
  | {
      outcome: "ACTIVE_ATTEMPT_EXISTS";
      payment: PaymentRecord;
      activeProviderReference: string;
    }
  | {
      outcome: "ALREADY_CONFIRMED";
      orderNumber: string;
      payment: PaymentRecord;
    }
  | {
      outcome: "ORDER_NOT_PENDING";
      cancelReason: OrderCancelReason | null;
      payment: PaymentRecord;
    }
  | {
      outcome: "PAYMENT_CANCELLED";
      payment: PaymentRecord;
    };

/** Result of confirming payment inside a single locked order transaction. */
export type ConfirmPaymentTxResult =
  | { outcome: "CONFIRMED"; order: OrderRecord; lateReReserved: boolean }
  | {
      outcome: "NEEDS_REFUND";
      order: OrderRecord;
      reason: "REPLACED" | "STOCK_UNAVAILABLE";
    }
  | { outcome: "NOOP"; order: OrderRecord };

/** Result of atomically reusing a `PENDING_PAYMENT` order under its row lock. */
export type ReusePendingOrderResult =
  | { outcome: "REUSED" }
  | { outcome: "ALREADY_CONFIRMED"; orderNumber: string }
  | { outcome: "CANCELLED"; cancelReason: OrderCancelReason | null };

/** Result of attempting to insert a webhook event deduplication record. */
export type WebhookEventClaimResult =
  | { status: "CLAIMED"; id: string }
  | { status: "ALREADY_PROCESSED" }
  | { status: "IN_PROGRESS" }
  | { status: "RETRY_UNPROCESSED"; id: string };

/** Clock port for deterministic time in unit and integration tests. */
export interface CheckoutClock {
  now(): Date;
}

/** Structured logger port (must never receive PII or secrets). */
export interface CheckoutLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
  error(event: string, fields: Record<string, unknown>): void;
}

/** Repository port abstracting all checkout PostgreSQL persistence and locking. */
export interface CheckoutRepository {
  /** Loads only the customer profile snapshot (no order history scan). */
  findCustomerProfile(userId: string): Promise<CheckoutUserSnapshot | null>;

  /**
   * Loads customer profile and latest valid non-`REPLACED` order address
   * snapshot from a bounded window of recent orders with a non null address.
   */
  getCustomerContext(userId: string): Promise<{
    user: CheckoutUserSnapshot | null;
    latestShippingAddress: unknown;
  }>;

  /** Loads unlocked checkout read state (cart, catalog, active pending order, shipping zones). */
  loadReadContext(userId: string, now: Date): Promise<CheckoutCartContext>;

  /**
   * Conditionally lowers cart item quantities discovered during a checkout read
   * without bumping `carts.updated_at`. Skips any update if the cart or line
   * quantity changed concurrently since the read.
   */
  lowerCartItemQuantitiesSilently(
    cartId: string,
    expectedCartUpdatedAt: Date | null,
    updates: readonly LoweredCartItemUpdate[],
  ): Promise<void>;

  /** Finds a customer's current `PENDING_PAYMENT` order, if any. */
  findPendingOrderByUserId(userId: string): Promise<OrderRecord | null>;

  /**
   * Finds an order by order number with its full status event history (for
   * owner-checked tracking detail reads).
   */
  findOrderByNumber(orderNumber: string): Promise<OrderRecord | null>;

  /**
   * Finds an order by order number without loading status events. Used by the
   * frequently polled checkout status read and reconciliation reloads.
   */
  findOrderByNumberWithoutEvents(
    orderNumber: string,
  ): Promise<OrderRecord | null>;

  /** Finds an order by ID without loading status events. */
  findOrderById(orderId: string): Promise<OrderRecord | null>;

  /** Finds an order by ID with its full status event history. */
  findOrderByIdWithEvents(orderId: string): Promise<OrderRecord | null>;

  /** Lists lean summary rows for a user's latest non-REPLACED orders, newest first. */
  listRecentOrdersByUser(
    userId: string,
    limit: number,
  ): Promise<OrderSummaryRecord[]>;

  /** Finds an order by a `Payment.providerReference`, falling back to `orderId`. */
  findOrderByProviderReferenceOrId(
    providerReference: string,
    fallbackOrderId: string | undefined,
  ): Promise<OrderRecord | null>;

  /** Finds an order and payment reference by `Payment.refundId`, falling back to `providerReference`. */
  findOrderByRefundIdOrProviderReference(
    refundId: string,
    providerReference: string | null,
  ): Promise<{ order: OrderRecord; providerReference: string } | null>;

  /**
   * Executes a callback inside a transaction holding `SELECT ... FOR UPDATE` on
   * the customer's `carts` row (creating an empty cart row first if needed so
   * the lock always serializes concurrent checkout requests per customer).
   */
  withLockedCustomerCart<T>(
    userId: string,
    now: Date,
    fn: (tx: LockedCustomerCartTx) => Promise<T>,
  ): Promise<T>;

  /**
   * Atomically locks the order row and inserts a `Payment` row as `PENDING`
   * only when the order is still `PENDING_PAYMENT` and `UNPAID`. If the order
   * was concurrently replaced, cancelled, or confirmed, records the attempt as
   * `CANCELLED` for audit durability and reports the non-pending outcome.
   */
  recordPaymentAttemptIfOrderPending(input: {
    orderId: string;
    providerReference: string;
    amount: number;
    currency: CurrencyCode;
    now: Date;
  }): Promise<RecordPaymentAttemptIfPendingResult>;

  /**
   * Atomically locks the order row, confirms it is still `PENDING_PAYMENT` and
   * `UNPAID` with an eligible `PENDING`/`FAILED` payment attempt, resets
   * `expiresAt` and `notes`, clears payment failure fields, stores the cleared
   * decline fingerprint (so a fresh decline after the retry is not mistaken for
   * the old one), and updates `lastStripeEventCreatedAt` (truncated to Stripe's
   * whole second resolution). Never mutates settled or cancelled orders.
   */
  markOrderAndPaymentReused(input: {
    orderId: string;
    paymentId: string;
    expiresAt: Date;
    notes: string | null;
    now: Date;
    staleFailureFingerprint: string | null;
  }): Promise<ReusePendingOrderResult>;

  /** Marks a specific `Payment` row `CANCELLED` (e.g. when Stripe intent was cancelled). */
  markPaymentCancelled(paymentId: string): Promise<void>;

  /**
   * Records a payment failure on a `Payment` row when `eventCreatedAt` is at or
   * after `lastStripeEventCreatedAt` at whole second precision (matching
   * Stripe's `event.created` resolution), allowing `PAYMENT_FAILURE_CLOCK_TOLERANCE_MS`
   * of drift because the retry stamp comes from the API server clock while the
   * event time comes from Stripe. The payment must not be `SUCCEEDED`. Stores
   * the failed attempt fingerprint so a status read can tell whether a later
   * decline is new or already recorded.
   */
  recordPaymentFailure(input: {
    providerReference: string;
    failureCode: string | null;
    failureMessage: string;
    eventCreatedAt: Date;
    failureFingerprint: string | null;
    /** Clock time used to stamp the payment row `updated_at`. */
    now: Date;
  }): Promise<boolean>;

  /**
   * Transitions a `PENDING_PAYMENT` order to `CANCELLED` under a single row
   * `FOR UPDATE` (or `FOR UPDATE SKIP LOCKED`) lock, marks its payments
   * `CANCELLED`, and releases its stock in sorted `variantId` order.
   *
   * When `reason === "EXPIRED"`, also requires `expiresAt <= now` under the row
   * lock so a concurrent hold renewal cannot be cancelled as expired.
   *
   * When `expectedProviderReference` is supplied, transitions the order only
   * if that reference is still the active attempt (no newer active attempt
   * exists); otherwise marks only that historical `Payment` row `CANCELLED`
   * and returns `false`.
   *
   * When `onlyIfNoPaymentAttempts` is true, transitions the order only if zero
   * `Payment` rows exist for the order so a delayed initial creation failure
   * never cancels an order concurrently recovered by another request.
   */
  cancelPendingOrderAndReleaseStock(input: {
    orderId: string;
    reason: OrderCancelReason;
    now: Date;
    skipLocked?: boolean;
    expectedProviderReference?: string;
    onlyIfNoPaymentAttempts?: boolean;
  }): Promise<boolean>;

  /**
   * Moves an expired `PENDING_PAYMENT` order with a payment amount or currency
   * mismatch into `CANCELLED` (`PAYMENT_MISMATCH`, `paymentStatus = FAILED`),
   * records `failureCode = "PAYMENT_MISMATCH"` on the payment row, and
   * releases held stock in sorted `variantId` order.
   *
   * Under the order row lock, requires `expiresAt <= now` and requires
   * `providerReference` to still be the active attempt. When superseded by a
   * newer active attempt, records `PAYMENT_MISMATCH` only on that historical
   * payment audit row and returns `false` without cancelling the order or
   * releasing stock.
   */
  cancelPendingOrderForPaymentMismatch(input: {
    orderId: string;
    providerReference: string;
    failureMessage: string;
    now: Date;
    skipLocked?: boolean;
  }): Promise<boolean>;

  /**
   * Pushes `expiresAt` forward and touches `updatedAt` for a `PENDING_PAYMENT`
   * order whose Stripe PaymentIntent is still `processing`.
   */
  deferPendingOrderExpiry(
    orderId: string,
    nextExpiresAt: Date,
    now: Date,
  ): Promise<void>;

  /**
   * Touches `updatedAt` on a `PENDING_PAYMENT` order after a failed sweep
   * attempt without changing `expiresAt`, rotating persistently failing orders
   * behind newer expired orders so the sweep queue never starves.
   */
  recordExpiryAttemptFailure(orderId: string, now: Date): Promise<void>;

  /**
   * Atomically confirms a `PENDING_PAYMENT` or late-succeeded `CANCELLED` order
   * under a single-row `FOR UPDATE` order lock, updates `Payment` to `SUCCEEDED`,
   * and deletes purchased `cart_items` by `(cartId, variantId)` without locking `carts`.
   */
  confirmOrderPayment(input: {
    orderId: string;
    providerReference: string;
    now: Date;
  }): Promise<ConfirmPaymentTxResult>;

  /**
   * Atomically persists a late success refund's ID and status on the matching
   * `SUCCEEDED` `Payment` row under the order row lock, updating
   * `Order.paymentStatus` to `REFUNDED` only when `refundStatus === "SUCCEEDED"`
   * (and reverting `REFUNDED` to `UNPAID` if an asynchronous failure supersedes
   * it). Ignores non-`CANCELLED` or `PAID` orders and never overwrites a
   * different already-tracked `refundId`.
   */
  recordLateSuccessRefundState(input: {
    orderId: string;
    providerReference: string;
    refundId: string;
    refundStatus: PaymentRefundStatus;
    refundFailureReason: string | null;
    now: Date;
  }): Promise<{ applied: boolean; order: OrderRecord }>;

  /**
   * Fetches up to `limit` IDs of `PENDING_PAYMENT` orders whose `expiresAt < now`,
   * ordered fairly by `updatedAt ASC, expiresAt ASC, id ASC`, without holding row locks.
   */
  findExpiredPendingOrderIds(now: Date, limit: number): Promise<string[]>;

  /**
   * Claims a webhook event row (`INSERT ... ON CONFLICT DO NOTHING`) and reports
   * whether it is newly claimed, already processed, or needs retry.
   */
  claimWebhookEvent(input: {
    eventId: string;
    type: string;
    now: Date;
  }): Promise<WebhookEventClaimResult>;

  /** Marks a claimed webhook event as processed (`processedAt = now`). */
  markWebhookEventProcessed(eventRecordId: string, now: Date): Promise<void>;
}

/** Operations available inside `withLockedCustomerCart`. */
export interface LockedCustomerCartTx {
  readonly context: CheckoutCartContext;

  /**
   * Creates a new `PENDING_PAYMENT` order, increments `order_number_counters`,
   * optionally cancels a `REPLACED` prior pending order, and applies sorted net
   * stock deltas in one transaction. Throws/rolls back via `INSUFFICIENT_STOCK`
   * if any conditional stock decrement affects 0 rows.
   */
  createOrReplacePendingOrder(input: {
    replaceOrder: {
      id: string;
      items: VariantQuantity[];
      cancelledProviderReferences: readonly string[];
    } | null;
    newOrder: CreatePendingOrderDbInput;
  }): Promise<CommitOrderTxResult>;
}
