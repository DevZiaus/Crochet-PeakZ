import { getDhakaDateParts } from "../checkout/rules.js";
import type { OrderStatus } from "@crochet-peakz/shared";

/** Normalized delivery policy used for delivery window calculations. */
export interface DeliveryPolicy {
  processingDays: number;
  domesticDeliveryDays: { minDays: number; maxDays: number };
  internationalDeliveryDays: { minDays: number; maxDays: number };
}

/** Fallback delivery policy used when StoreSettings shipping_policy is missing or invalid. */
export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = {
  processingDays: 3,
  domesticDeliveryDays: { minDays: 5, maxDays: 7 },
  internationalDeliveryDays: { minDays: 14, maxDays: 21 },
};

/** Estimated delivery window snapshot stored on an order. */
export interface EstimatedDeliveryWindow {
  estimatedDeliveryMin: Date;
  estimatedDeliveryMax: Date;
}

/** Item shape needed for lead time calculation. */
export interface DeliveryWindowItem {
  product?: { leadTimeDays?: number | null } | null;
  isDigital?: boolean;
}

/** Input for computing a physical order's estimated delivery window. */
export interface ComputeEstimatedDeliveryWindowInput {
  paidAt: Date;
  digitalOnly: boolean;
  shippingAddress?: { countryCode?: string | null } | null;
  items: readonly DeliveryWindowItem[];
  shippingPolicy: unknown;
  onPolicyFallback?: () => void;
}

/** Parsed fulfillment stage states. */
export type FulfillmentStepState = "completed" | "current" | "upcoming";

/** Six fulfillment stages shown in the tracking stepper. */
export const FULFILLMENT_STAGES = [
  "CONFIRMED",
  "PROCESSING",
  "HANDCRAFTING",
  "READY_TO_SHIP",
  "SHIPPED",
  "DELIVERED",
] as const;

/** One fulfillment stage. */
export type FulfillmentStage = (typeof FULFILLMENT_STAGES)[number];

/** Projected stepper step. */
export interface FulfillmentStep {
  status: FulfillmentStage;
  state: FulfillmentStepState;
  recordedAt: Date | null;
}

const TRANSIT_PATTERN = /^\d+(-\d+)?$/;

function parseTransitRange(
  value: unknown,
): { minDays: number; maxDays: number } | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!TRANSIT_PATTERN.test(trimmed)) {
    return null;
  }
  const [minRaw, maxRaw] = trimmed.split("-");
  const minDays = Number(minRaw);
  const maxDays = maxRaw === undefined ? minDays : Number(maxRaw);
  if (
    !Number.isInteger(minDays) ||
    !Number.isInteger(maxDays) ||
    minDays < 0 ||
    maxDays < 0 ||
    minDays > 180 ||
    maxDays > 180 ||
    minDays > maxDays
  ) {
    return null;
  }
  return { minDays, maxDays };
}

function parseProcessingDays(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 60
  ) {
    return null;
  }
  return value;
}

/**
 * Validates a raw StoreSettings shipping_policy value. Any missing or invalid
 * field returns the safe default policy and invokes the fallback callback once.
 */
export function parseDeliveryPolicy(
  raw: unknown,
  onFallback?: () => void,
): DeliveryPolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    onFallback?.();
    return DEFAULT_DELIVERY_POLICY;
  }
  const record = raw as Record<string, unknown>;
  const processingDays = parseProcessingDays(record.processingDays);
  const domestic = parseTransitRange(record.domesticDeliveryDays);
  const international = parseTransitRange(record.internationalDeliveryDays);
  if (processingDays === null || !domestic || !international) {
    onFallback?.();
    return DEFAULT_DELIVERY_POLICY;
  }
  return {
    processingDays,
    domesticDeliveryDays: domestic,
    internationalDeliveryDays: international,
  };
}

function addCalendarDays(date: Date, days: number): Date {
  const result = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

/**
 * Computes the estimated delivery window in calendar days on the Asia/Dhaka
 * calendar, excluding the paid date itself (day zero is the paid date).
 * Digital only orders return null.
 */
export function computeEstimatedDeliveryWindow(
  input: ComputeEstimatedDeliveryWindowInput,
): EstimatedDeliveryWindow | null {
  if (input.digitalOnly) {
    return null;
  }

  const policy = parseDeliveryPolicy(
    input.shippingPolicy,
    input.onPolicyFallback,
  );
  const paidDateParts = getDhakaDateParts(input.paidAt);
  const paidDate = new Date(`${paidDateParts.isoDate}T00:00:00.000Z`);

  let maxLeadTimeDays = 0;
  for (const item of input.items) {
    const leadTime = item.product?.leadTimeDays;
    if (typeof leadTime === "number" && Number.isFinite(leadTime)) {
      maxLeadTimeDays = Math.max(maxLeadTimeDays, Math.max(0, leadTime));
    }
  }

  const prepDays = Math.max(policy.processingDays, maxLeadTimeDays);
  const isDomestic =
    (input.shippingAddress?.countryCode ?? "").toUpperCase() === "BD";
  const transit = isDomestic
    ? policy.domesticDeliveryDays
    : policy.internationalDeliveryDays;

  return {
    estimatedDeliveryMin: addCalendarDays(paidDate, prepDays + transit.minDays),
    estimatedDeliveryMax: addCalendarDays(paidDate, prepDays + transit.maxDays),
  };
}

/**
 * Returns a trimmed URL only when it is a valid https URL with a non empty
 * hostname and no embedded credentials. Everything else returns null.
 */
export function sanitizeTrackingUrl(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/** Checks whether an order status is part of the six stage fulfillment flow. */
export function isFulfillmentStatus(
  status: OrderStatus,
): status is FulfillmentStage {
  return (FULFILLMENT_STAGES as readonly OrderStatus[]).includes(status);
}

/**
 * Projects the six stage fulfillment stepper for an order. The current stage
 * is `orderStatus`, earlier stages are completed even when skipped, and later
 * stages are upcoming. Each stage shows the earliest recorded event time for
 * that status or null when it was skipped.
 */
export function projectFulfillmentStepper(input: {
  orderStatus: OrderStatus;
  events: readonly { status: OrderStatus; createdAt: Date | string }[];
}): FulfillmentStep[] {
  const currentIndex = isFulfillmentStatus(input.orderStatus)
    ? FULFILLMENT_STAGES.indexOf(input.orderStatus)
    : -1;

  return FULFILLMENT_STAGES.map((status, index) => {
    let earliest: Date | null = null;
    for (const event of input.events) {
      if (event.status !== status) {
        continue;
      }
      const createdAt =
        event.createdAt instanceof Date
          ? event.createdAt
          : new Date(event.createdAt);
      if (Number.isNaN(createdAt.getTime())) {
        continue;
      }
      if (earliest === null || createdAt.getTime() < earliest.getTime()) {
        earliest = createdAt;
      }
    }

    const state: FulfillmentStepState =
      currentIndex === -1
        ? "upcoming"
        : index < currentIndex
          ? "completed"
          : index === currentIndex
            ? "current"
            : "upcoming";

    return { status, state, recordedAt: earliest };
  });
}
