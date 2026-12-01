import type {
  CurrencyCode,
  OrderAddress,
  OrderCancelReason,
  OrderStatus,
  PaymentAttemptStatus,
  PaymentMode,
  PaymentStatus,
} from "@crochet-peakz/shared";
import type {
  CheckoutCurrency,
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
  currency: CheckoutCurrency;
  metadata: Record<string, string>;
  lastPaymentError: {
    code: string | null;
    message: string;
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

/** Verified inbound webhook event decoded by the payment gateway adapter. */
export interface VerifiedWebhookEvent {
  id: string;
  type: string;
  createdAt: Date;
  paymentIntent: PaymentIntentSnapshot | null;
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
  ): Promise<PaymentIntentSnapshot>;
  refundPaymentIntent(
    providerReference: string,
    idempotencyKey: string,
  ): Promise<{ refundId: string }>;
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
  createdAt: Date;
  updatedAt: Date;
}

/** Persisted OrderItem projection. */
export interface OrderItemRecord {
  id: string;
  productId: string;
  variantId: string | null;
  productTitle: string;
  variantDescription: string | null;
  unitPrice: number;
  quantity: number;
  totalPrice: number;
  isDigital: boolean;
}

/** Persisted Order projection with its items and payment attempts. */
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
  transactionId: string | null;
  shippingAddress: unknown;
  billingAddress: unknown;
  notes: string | null;
  expiresAt: Date | null;
  checkoutFingerprint: string | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: OrderCancelReason | null;
  createdAt: Date;
  updatedAt: Date;
  items: OrderItemRecord[];
  payments: PaymentRecord[];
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
  { status: "CREATED"; order: OrderRecord } | { status: "INSUFFICIENT_STOCK" };

/** Result of confirming payment inside a single locked order transaction. */
export type ConfirmPaymentTxResult =
  | { outcome: "CONFIRMED"; order: OrderRecord; lateReReserved: boolean }
  | {
      outcome: "NEEDS_REFUND";
      order: OrderRecord;
      reason: "REPLACED" | "STOCK_UNAVAILABLE";
    }
  | { outcome: "NOOP"; order: OrderRecord };

/** Result of attempting to insert a webhook event deduplication record. */
export type WebhookEventClaimResult =
  | { status: "CLAIMED"; id: string }
  | { status: "ALREADY_PROCESSED" }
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
  /** Loads customer profile and latest non-`REPLACED` order address snapshot. */
  getCustomerContext(userId: string): Promise<{
    user: CheckoutUserSnapshot | null;
    latestShippingAddress: unknown;
  }>;

  /** Loads unlocked checkout read state (cart, catalog, active pending order, shipping zones). */
  loadReadContext(userId: string, now: Date): Promise<CheckoutCartContext>;

  /** Finds a customer's current `PENDING_PAYMENT` order, if any. */
  findPendingOrderByUserId(userId: string): Promise<OrderRecord | null>;

  /** Finds an order by order number (for owner-checked reads). */
  findOrderByNumber(orderNumber: string): Promise<OrderRecord | null>;

  /** Finds an order by ID. */
  findOrderById(orderId: string): Promise<OrderRecord | null>;

  /** Finds an order by a `Payment.providerReference`, falling back to `orderId`. */
  findOrderByProviderReferenceOrId(
    providerReference: string,
    fallbackOrderId: string | undefined,
  ): Promise<OrderRecord | null>;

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
   * Inserts a `Payment` row (`ON CONFLICT (provider_reference) DO NOTHING`) and
   * returns the resulting row.
   */
  recordPaymentAttempt(input: {
    orderId: string;
    providerReference: string;
    amount: number;
    currency: CurrencyCode;
  }): Promise<PaymentRecord>;

  /**
   * Updates an order on reuse (reset `expiresAt`, update `notes`, reset target
   * `Payment` row to `PENDING`, clear `failureCode`/`failureMessage`, set
   * `lastStripeEventCreatedAt = now`).
   */
  markOrderAndPaymentReused(input: {
    orderId: string;
    paymentId: string;
    expiresAt: Date;
    notes: string | null;
    now: Date;
  }): Promise<void>;

  /** Marks a specific `Payment` row `CANCELLED` (e.g. when Stripe intent was cancelled). */
  markPaymentCancelled(paymentId: string): Promise<void>;

  /**
   * Records a payment failure on a `Payment` row if `eventCreatedAt` is not
   * older than `lastStripeEventCreatedAt` and the payment is not already `SUCCEEDED`.
   */
  recordPaymentFailure(input: {
    providerReference: string;
    failureCode: string | null;
    failureMessage: string;
    eventCreatedAt: Date;
  }): Promise<boolean>;

  /**
   * Transitions a `PENDING_PAYMENT` order to `CANCELLED` under a single-row
   * `FOR UPDATE SKIP LOCKED` lock, marks its payments `CANCELLED`, and releases
   * its stock in sorted `variantId` order. Returns true when cancelled.
   */
  cancelPendingOrderAndReleaseStock(input: {
    orderId: string;
    reason: OrderCancelReason;
    now: Date;
    skipLocked?: boolean;
  }): Promise<boolean>;

  /**
   * Pushes `expiresAt` forward for a `PENDING_PAYMENT` order whose Stripe
   * PaymentIntent is still `processing`.
   */
  deferPendingOrderExpiry(orderId: string, nextExpiresAt: Date): Promise<void>;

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
   * Marks an order `paymentStatus = REFUNDED` (leaving `orderStatus = CANCELLED`)
   * and updates its matching `Payment` row to `SUCCEEDED` after an idempotent refund.
   */
  markOrderRefundedAfterLateSuccess(input: {
    orderId: string;
    providerReference: string;
  }): Promise<void>;

  /**
   * Fetches up to `limit` IDs of `PENDING_PAYMENT` orders whose `expiresAt < now`,
   * ordered by `expiresAt ASC`, without holding row locks.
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
    } | null;
    newOrder: CreatePendingOrderDbInput;
  }): Promise<CommitOrderTxResult>;
}
