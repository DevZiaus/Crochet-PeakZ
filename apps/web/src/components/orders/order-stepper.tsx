import type { OrderStatus } from "@crochet-peakz/shared";
import { ORDER_STATUS_LABELS } from "@crochet-peakz/shared";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  formatOrderTimestamp,
  projectFulfillmentSteps,
  type FulfillmentStep,
} from "@/lib/orders/order-display";
import type { OrderStatusEventDto } from "@crochet-peakz/shared";

/** Props for {@link OrderStepper}. */
export interface OrderStepperProps {
  orderStatus: OrderStatus;
  events: readonly OrderStatusEventDto[];
  className?: string;
}

function stepCircleClass(step: FulfillmentStep): string {
  if (step.state === "completed") {
    return "border-success/40 bg-success/15 text-success";
  }
  if (step.state === "current") {
    return "border-primary bg-primary text-primary-foreground";
  }
  return "border-border bg-muted text-muted-foreground";
}

/**
 * Six stage fulfillment stepper. Earlier stages are marked completed even
 * when skipped, the current stage carries aria-current="step", and recorded
 * dates come from the earliest event for each status.
 */
export function OrderStepper({
  orderStatus,
  events,
  className,
}: OrderStepperProps) {
  const steps = projectFulfillmentSteps(orderStatus, events);

  return (
    <ol
      className={cn(
        "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3",
        className,
      )}
      aria-label="Order progress"
    >
      {steps.map((step) => {
        const timestampLabel = step.recordedAt
          ? formatOrderTimestamp(step.recordedAt)
          : null;
        return (
          <li
            key={step.status}
            aria-current={step.state === "current" ? "step" : undefined}
            className={cn(
              "flex items-start gap-3 rounded-lg border p-3",
              step.state === "current"
                ? "border-primary bg-primary/5"
                : "border-border bg-card",
            )}
          >
            <span
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                stepCircleClass(step),
              )}
              aria-hidden="true"
            >
              {step.state === "completed" ? (
                <Check className="size-4" />
              ) : (
                <span>{ORDER_STATUS_LABELS[step.status].slice(0, 1)}</span>
              )}
            </span>
            <div className="min-w-0 space-y-0.5">
              <p
                className={cn(
                  "text-sm font-medium",
                  step.state === "upcoming"
                    ? "text-muted-foreground"
                    : "text-foreground",
                )}
              >
                {ORDER_STATUS_LABELS[step.status]}
              </p>
              {step.state === "current" ? (
                <span className="sr-only">Current step</span>
              ) : null}
              {timestampLabel ? (
                <p className="text-xs text-muted-foreground">
                  <time dateTime={step.recordedAt ?? undefined}>
                    {timestampLabel}
                  </time>
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
