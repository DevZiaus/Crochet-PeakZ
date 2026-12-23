import { sha256Hex } from "./sha256.js";
import {
  CHECKOUT_HOLD_MS,
  CHECKOUT_LATE_SUCCESS_REFUND_SOURCE,
  CHECKOUT_MAX_PROCESSING_HOLD_MS,
  CHECKOUT_PROCESSING_DEFER_MS,
  type CheckoutCancelReason,
  type CheckoutCurrency,
  type CheckoutDomainTotals,
  type CheckoutFingerprintInput,
  type CheckoutGatewayRefundStatus,
  type CheckoutOrderStatus,
  type CheckoutPaymentRefundStatus,
  type CheckoutPaymentStatus,
  type CheckoutTotalsLineInput,
  type FullOrderRefundMatchInput,
  type LatePaymentSuccessAction,
  type SelectedShippingZone,
  type ShippingZoneSnapshot,
  type VariantQuantity,
  type VariantStockDelta,
} from "./types.js";

const STORE_TIME_ZONE = "Asia/Dhaka";

/**
 * Converts a major currency amount to integer minor units (poisha or cents).
 *
 * @param amount Major currency amount.
 * @returns Integer minor units.
 */
export function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

/**
 * Converts integer minor units back to major currency units.
 *
 * @param minor Integer minor units.
 * @returns Major currency amount.
 */
export function fromMinorUnits(minor: number): number {
  return minor / 100;
}

/**
 * Computes checkout subtotal, flat rate shipping, and grand total in integer
 * minor units. Only `OK` and `LOWERED` lines with non-null prices contribute.
 *
 * @param lines Resolved cart lines.
 * @param shippingAmount Quoted shipping amount in major units, or `null` if unavailable.
 * @param currency Active order currency.
 * @returns Major and minor unit totals.
 */
export function calculateCheckoutDomainTotals(
  lines: readonly CheckoutTotalsLineInput[],
  shippingAmount: number | null,
  currency: CheckoutCurrency,
): CheckoutDomainTotals {
  let subtotalMinor = 0;

  for (const line of lines) {
    if (line.status !== "OK" && line.status !== "LOWERED") {
      continue;
    }
    const unitPrice =
      currency === "BDT" ? line.unitPriceBdt : line.unitPriceUsd;
    if (unitPrice === null) {
      continue;
    }
    subtotalMinor += toMinorUnits(unitPrice) * line.quantity;
  }

  if (shippingAmount === null) {
    return {
      subtotal: fromMinorUnits(subtotalMinor),
      subtotalMinor,
      shipping: null,
      shippingMinor: null,
      total: null,
      totalMinor: null,
    };
  }

  const shippingMinor = toMinorUnits(shippingAmount);
  const totalMinor = subtotalMinor + shippingMinor;

  return {
    subtotal: fromMinorUnits(subtotalMinor),
    subtotalMinor,
    shipping: fromMinorUnits(shippingMinor),
    shippingMinor,
    total: fromMinorUnits(totalMinor),
    totalMinor,
  };
}

/**
 * Chooses the active shipping zone for a destination country code.
 * Matches an explicit country entry first, else the `"*"` fallback zone.
 * Ties are broken deterministically by `createdAt ASC, id ASC`.
 *
 * @param zones Candidate shipping zones.
 * @param countryCode Destination ISO 3166-1 alpha-2 country code.
 * @param currency Active currency (`BDT` or `USD`).
 * @returns Matching zone and base rate, or `null` when no active zone matches.
 */
export function selectShippingZone(
  zones: readonly ShippingZoneSnapshot[],
  countryCode: string,
  currency: CheckoutCurrency,
): SelectedShippingZone | null {
  const normalizedCountry = countryCode.trim().toUpperCase();
  const activeZones = zones
    .filter((zone) => zone.isActive)
    .sort((a, b) => {
      const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });

  const exactMatch = activeZones.find((zone) =>
    zone.countries.some((c) => c.trim().toUpperCase() === normalizedCountry),
  );
  const chosen =
    exactMatch ??
    activeZones.find((zone) => zone.countries.some((c) => c.trim() === "*"));

  if (!chosen) {
    return null;
  }

  const rate = currency === "BDT" ? chosen.baseRateBdt : chosen.baseRateUsd;
  const amountMinor = toMinorUnits(rate);

  return {
    id: chosen.id,
    name: chosen.name,
    amount: fromMinorUnits(amountMinor),
    amountMinor,
  };
}

/** Calendar day components in `Asia/Dhaka` timezone. */
export interface DhakaDateParts {
  /** Four digit year (e.g. `"2026"`). */
  year: string;
  /** Two digit month (`"01"`..`"12"`). */
  month: string;
  /** Two digit day (`"01"`..`"31"`). */
  day: string;
  /** ISO calendar date (`"YYYY-MM-DD"`), matching the `DATE` primary key in `order_number_counters`. */
  isoDate: string;
  /** Six digit compact date (`"YYMMDD"`). */
  yyMmDd: string;
}

/**
 * Extracts calendar date parts in `Asia/Dhaka` (store timezone).
 *
 * @param date Instant to convert.
 * @returns Asia/Dhaka date components.
 */
export function getDhakaDateParts(date: Date): DhakaDateParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: STORE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";

  return {
    year,
    month,
    day,
    isoDate: `${year}-${month}-${day}`,
    yyMmDd: `${year.slice(-2)}${month}${day}`,
  };
}

/**
 * Formats a gap free Crochet PeakZ order number (`CP-YYMMDD-NNNN`).
 * Uses the `Asia/Dhaka` calendar day and grows naturally past 4 digits above 9999.
 *
 * @param date Order creation instant.
 * @param sequence Positive 1-based counter value for that day.
 * @returns Formatted order number string.
 */
export function formatOrderNumber(date: Date, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RangeError("Order number sequence must be a positive integer");
  }
  const { yyMmDd } = getDhakaDateParts(date);
  const suffix = String(sequence).padStart(4, "0");
  return `CP-${yyMmDd}-${suffix}`;
}

function normalizeText(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed.toLowerCase();
}

function normalizePhone(phone: string): string {
  return phone
    .trim()
    .replace(/[\s\-()]/g, "")
    .toLowerCase();
}

/**
 * Builds the canonical JSON payload hashed for `Order.checkoutFingerprint`.
 * Lines are sorted by `variantId`, text is trimmed and lowercased, optional
 * blanks become `null`, phone strips spaces/hyphens/parentheses, `countryCode`
 * is uppercased, and `countryName` is excluded.
 *
 * @param input Checkout quote and address values.
 * @returns Canonical JSON string.
 */
export function canonicalizeCheckoutFingerprint(
  input: CheckoutFingerprintInput,
): string {
  const sortedLines = [...input.lines]
    .sort((a, b) => {
      if (a.variantId < b.variantId) return -1;
      if (a.variantId > b.variantId) return 1;
      return 0;
    })
    .map((line) => [line.variantId, line.quantity, line.unitPriceMinor]);

  const canonical = {
    currency: input.currency,
    lines: sortedLines,
    shippingMinor: input.shippingMinor,
    address: {
      fullName: normalizeText(input.address.fullName) ?? "",
      phone: normalizePhone(input.address.phone),
      streetAddress: normalizeText(input.address.streetAddress) ?? "",
      city: normalizeText(input.address.city) ?? "",
      stateDivision: normalizeText(input.address.stateDivision),
      postalCode: normalizeText(input.address.postalCode),
      countryCode: input.address.countryCode.trim().toUpperCase(),
    },
  };

  return JSON.stringify(canonical);
}

/**
 * Computes the 64 character lowercase `SHA-256` hex fingerprint for an order
 * payload so repeated Pay clicks can safely reuse or replace a pending order.
 *
 * @param input Checkout quote and address values.
 * @returns 64 character lowercase hex `SHA-256` digest.
 */
export function computeCheckoutFingerprint(
  input: CheckoutFingerprintInput,
): string {
  return sha256Hex(canonicalizeCheckoutFingerprint(input));
}

/**
 * Returns the Stripe PaymentIntent `payment_method_types` allowed for a currency.
 * `USD` enables `card` and `link`; `BDT` enables `card` only.
 *
 * @param currency Active order currency.
 * @returns Non empty list of Stripe payment method types.
 */
export function paymentMethodTypesForCurrency(
  currency: CheckoutCurrency,
): ("card" | "link")[] {
  return currency === "USD" ? ["card", "link"] : ["card"];
}

/**
 * Computes the stock reservation expiration timestamp (`now + 30 minutes`).
 *
 * @param now Current clock instant.
 * @returns Expiration timestamp.
 */
export function computeOrderExpiry(now: Date): Date {
  return new Date(now.getTime() + CHECKOUT_HOLD_MS);
}

/**
 * Computes the deferred `expiresAt` timestamp when the expiry sweep observes a
 * Stripe PaymentIntent still in `processing`: pushes forward 5 minutes, capped
 * at `createdAt + 24 hours`. Returns `null` once `now` reaches or passes the
 * 24 hour cap so the caller expires the local hold instead of reinserting a
 * past timestamp into the sweep queue.
 *
 * @param now Current clock instant.
 * @param createdAt Order creation instant.
 * @returns Updated future `expiresAt` timestamp, or `null` when the 24 hour cap is reached.
 */
export function computeDeferredProcessingExpiry(
  now: Date,
  createdAt: Date,
): Date | null {
  const maxMs = createdAt.getTime() + CHECKOUT_MAX_PROCESSING_HOLD_MS;
  if (now.getTime() >= maxMs) {
    return null;
  }
  const deferredMs = now.getTime() + CHECKOUT_PROCESSING_DEFER_MS;
  return new Date(Math.min(deferredMs, maxMs));
}

/**
 * Determines the `OrderCancelReason` when a `payment_intent.canceled` event or
 * status reconcile observes a cancelled PaymentIntent.
 *
 * @param expiresAt Order hold expiration timestamp, if any.
 * @param now Current clock instant.
 * @returns `EXPIRED` when past `expiresAt`, else `PAYMENT_FAILED`.
 */
export function resolveCancelReasonForStripeCanceled(
  expiresAt: Date | null,
  now: Date,
): CheckoutCancelReason {
  if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) {
    return "EXPIRED";
  }
  return "PAYMENT_FAILED";
}

/**
 * Checks whether an order is eligible to move from `PENDING_PAYMENT` to `CONFIRMED`.
 *
 * @param orderStatus Current order status.
 * @param paymentStatus Current order payment status.
 * @returns True when the order is pending and unpaid.
 */
export function canConfirmPendingOrder(
  orderStatus: CheckoutOrderStatus,
  paymentStatus: CheckoutPaymentStatus,
): boolean {
  return orderStatus === "PENDING_PAYMENT" && paymentStatus === "UNPAID";
}

/**
 * Checks whether an order is eligible to cancel out of `PENDING_PAYMENT`.
 *
 * @param orderStatus Current order status.
 * @returns True when currently `PENDING_PAYMENT`.
 */
export function canCancelPendingOrder(
  orderStatus: CheckoutOrderStatus,
): boolean {
  return orderStatus === "PENDING_PAYMENT";
}

/**
 * Classifies how `confirmPayment` should handle a `succeeded` PaymentIntent
 * based on the order's current status, payment status, cancel reason, and
 * whether a payment attempt has already been atomically claimed as `SUCCEEDED`
 * for a pending late success refund.
 *
 * @param orderStatus Current order status.
 * @param paymentStatus Current payment status.
 * @param cancelReason Current cancellation reason (if cancelled).
 * @param hasSucceededPayment True when an attempt on this order is already `SUCCEEDED`.
 * @returns Transition action to take.
 */
export function classifyPaymentSuccess(
  orderStatus: CheckoutOrderStatus,
  paymentStatus: CheckoutPaymentStatus,
  cancelReason: CheckoutCancelReason | null,
  hasSucceededPayment = false,
): LatePaymentSuccessAction {
  if (paymentStatus === "PAID" || paymentStatus === "REFUNDED") {
    return "NOOP";
  }
  if (orderStatus === "PENDING_PAYMENT" && paymentStatus === "UNPAID") {
    return "CONFIRM_PENDING";
  }
  if (orderStatus === "CANCELLED" && paymentStatus === "UNPAID") {
    if (hasSucceededPayment) {
      return "RESUME_REFUND";
    }
    if (cancelReason === "EXPIRED" || cancelReason === "PAYMENT_FAILED") {
      return "RE_RESERVE_AND_CONFIRM";
    }
    if (cancelReason === "REPLACED") {
      return "REFUND_REPLACED";
    }
  }
  return "NOOP";
}

/**
 * Maps a gateway refund status into the persisted `PaymentRefundStatus` enum.
 * `pending` and `requires_action` both remain `PENDING` until Stripe confirms
 * completion or failure.
 *
 * @param status Normalized gateway refund status.
 * @returns Persisted refund status.
 */
export function mapGatewayRefundStatus(
  status: CheckoutGatewayRefundStatus,
): CheckoutPaymentRefundStatus {
  if (status === "succeeded") {
    return "SUCCEEDED";
  }
  if (status === "failed") {
    return "FAILED";
  }
  if (status === "canceled") {
    return "CANCELED";
  }
  return "PENDING";
}

/**
 * Guards refund status transitions for a single refund record so stale
 * `PENDING` deliveries never overwrite a terminal status, while an
 * asynchronous `FAILED` or `CANCELED` notification can still supersede an
 * earlier `PENDING` or `SUCCEEDED` state.
 *
 * @param current Current stored refund status for the same refund ID, or `null`.
 * @param next Incoming refund status.
 * @returns True when the incoming status should be applied.
 */
export function canTransitionRefundStatus(
  current: CheckoutPaymentRefundStatus | null,
  next: CheckoutPaymentRefundStatus,
): boolean {
  if (current === null) {
    return true;
  }
  if (next === "PENDING") {
    return current === "PENDING";
  }
  if (next === "SUCCEEDED") {
    return current !== "FAILED" && current !== "CANCELED";
  }
  return true;
}

/**
 * Verifies that a gateway refund matches the payment's PaymentIntent and covers
 * the full order amount in the exact order currency. Rejects partial refunds,
 * currency mismatches, missing fields, and unrelated PaymentIntents.
 *
 * @param input Gateway refund fields and expected order payment values.
 * @returns True only when PaymentIntent, integer minor amount, and currency all match.
 */
export function isMatchingFullOrderRefund(
  input: FullOrderRefundMatchInput,
): boolean {
  if (input.refundPaymentIntentId !== input.expectedProviderReference) {
    return false;
  }
  if (
    input.refundAmountMinor === null ||
    !Number.isInteger(input.refundAmountMinor) ||
    input.refundAmountMinor !== input.expectedAmountMinor
  ) {
    return false;
  }
  if (input.refundCurrency !== input.expectedCurrency) {
    return false;
  }
  return true;
}

/**
 * Checks whether refund metadata positively identifies an automatic late success
 * refund created by Crochet PeakZ for the given order.
 *
 * @param metadata Refund metadata key/value map from Stripe.
 * @param orderId Internal order identifier.
 * @returns True when the metadata matches our automatic refund tag for this order.
 */
export function isAutomaticLateSuccessRefundMetadata(
  metadata: Readonly<Record<string, string>>,
  orderId: string,
): boolean {
  return (
    metadata["checkoutRefundSource"] === CHECKOUT_LATE_SUCCESS_REFUND_SOURCE &&
    metadata["orderId"] === orderId
  );
}

/**
 * Truncates a timestamp down to whole second precision to match Stripe's
 * integer Unix second `event.created` resolution.
 *
 * @param date Instant to normalize.
 * @returns Whole second `Date` with milliseconds cleared.
 */
export function truncateToStripeSecond(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 1000) * 1000);
}

/**
 * Clock drift allowance applied when comparing Stripe's `event.created` against
 * `lastStripeEventCreatedAt`. A retry stamps that column from the API server
 * clock while a failure webhook carries Stripe's clock, so a host running ahead
 * of Stripe would otherwise drop a genuinely fresh decline as stale. One minute
 * absorbs realistic drift while staying far below the multi minute gaps the
 * stale guard exists to reject.
 */
export const PAYMENT_FAILURE_CLOCK_TOLERANCE_MS = 60_000;

/**
 * Guards against stale `payment_intent.payment_failed` deliveries overwriting
 * a newer payment retry attempt. Both timestamps are normalized to whole
 * second precision (matching Stripe's `event.created` resolution); same second
 * events are accepted so rapid declines right after a retry are never dropped.
 * The retry stamp comes from the API server clock and the event time from
 * Stripe, so an event within `PAYMENT_FAILURE_CLOCK_TOLERANCE_MS` before the
 * stamp is still treated as fresh.
 *
 * @param eventCreatedAt Timestamp from Stripe `event.created`.
 * @param lastStripeEventCreatedAt Timestamp stored on the `Payment` row.
 * @param clockToleranceMs Drift allowance in milliseconds; defaults to `PAYMENT_FAILURE_CLOCK_TOLERANCE_MS`.
 * @returns True when the failure event should be applied.
 */
export function shouldApplyPaymentFailureEvent(
  eventCreatedAt: Date,
  lastStripeEventCreatedAt: Date | null,
  clockToleranceMs: number = PAYMENT_FAILURE_CLOCK_TOLERANCE_MS,
): boolean {
  if (lastStripeEventCreatedAt === null) {
    return true;
  }
  return (
    truncateToStripeSecond(eventCreatedAt).getTime() + clockToleranceMs >=
    truncateToStripeSecond(lastStripeEventCreatedAt).getTime()
  );
}

/**
 * Aggregates duplicate variant entries and sorts them ascending by `variantId`
 * so stock reservations and releases never deadlock across concurrent orders.
 *
 * @param items Variant quantities to sort.
 * @returns Aggregated list sorted by `variantId` ascending.
 */
export function sortVariantQuantities(
  items: readonly VariantQuantity[],
): VariantQuantity[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    if (item.quantity <= 0) {
      continue;
    }
    totals.set(
      item.variantId,
      (totals.get(item.variantId) ?? 0) + item.quantity,
    );
  }
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([variantId, quantity]) => ({ variantId, quantity }));
}

/**
 * Computes net per-variant stock deltas (`delta = reserved - released`) sorted
 * ascending by `variantId`. Positive deltas decrement stock conditionally;
 * negative deltas release stock; zero deltas need no write.
 *
 * @param released Items being released (e.g. replaced order items).
 * @param reserved Items being reserved (e.g. new order items).
 * @returns Sorted non zero stock deltas.
 */
export function computeSortedStockDeltas(
  released: readonly VariantQuantity[],
  reserved: readonly VariantQuantity[],
): VariantStockDelta[] {
  const net = new Map<string, number>();
  for (const item of released) {
    net.set(item.variantId, (net.get(item.variantId) ?? 0) - item.quantity);
  }
  for (const item of reserved) {
    net.set(item.variantId, (net.get(item.variantId) ?? 0) + item.quantity);
  }
  return [...net.entries()]
    .filter(([, delta]) => delta !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([variantId, delta]) => ({ variantId, delta }));
}
