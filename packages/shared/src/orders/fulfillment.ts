import type { OrderStatus } from "../types/index.js";

/** Six fulfillment stages shown in the order tracking stepper. */
export const FULFILLMENT_STAGES = [
  "CONFIRMED",
  "PROCESSING",
  "HANDCRAFTING",
  "READY_TO_SHIP",
  "SHIPPED",
  "DELIVERED",
] as const;

/** One fulfillment stage in the tracking stepper. */
export type FulfillmentStage = (typeof FULFILLMENT_STAGES)[number];

/** Step state shown in the tracking stepper. */
export type FulfillmentStepState = "completed" | "current" | "upcoming";

/** Projected stepper step with the input event timestamp type. */
export interface FulfillmentStep<TTimestamp = string> {
  status: FulfillmentStage;
  state: FulfillmentStepState;
  recordedAt: TTimestamp | null;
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
 * Projects the six stage fulfillment stepper from recorded status events.
 * Earlier stages are completed even when skipped, the current stage carries
 * the active marker, and each stage records the earliest event timestamp.
 * Non fulfillment statuses leave every stage upcoming while keeping recorded
 * timestamps. Events with an unparseable timestamp are ignored.
 */
export function projectFulfillmentStepper<
  TTimestamp extends string | Date,
>(input: {
  orderStatus: OrderStatus;
  events: readonly { status: OrderStatus; createdAt: TTimestamp }[];
}): FulfillmentStep<TTimestamp>[] {
  const currentIndex = isFulfillmentStatus(input.orderStatus)
    ? FULFILLMENT_STAGES.indexOf(input.orderStatus)
    : -1;

  return FULFILLMENT_STAGES.map((status, index) => {
    let recordedAt: TTimestamp | null = null;
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const event of input.events) {
      if (event.status !== status) {
        continue;
      }
      const time =
        event.createdAt instanceof Date
          ? event.createdAt.getTime()
          : new Date(event.createdAt).getTime();
      if (!Number.isNaN(time) && time < earliestMs) {
        earliestMs = time;
        recordedAt = event.createdAt;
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

    return { status, state, recordedAt };
  });
}
