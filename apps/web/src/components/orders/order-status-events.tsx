import type { OrderStatusEventDto } from "@crochet-peakz/shared";
import { ORDER_STATUS_LABELS } from "@crochet-peakz/shared";
import { formatOrderTimestamp } from "@/lib/orders/order-display";

/** Props for {@link OrderStatusEvents}. */
export interface OrderStatusEventsProps {
  events: readonly OrderStatusEventDto[];
}

/** Chronological recorded status updates for a tracked order. */
export function OrderStatusEvents({ events }: OrderStatusEventsProps) {
  return (
    <section aria-labelledby="status-updates-heading">
      <h2
        id="status-updates-heading"
        className="font-heading text-lg font-semibold text-foreground"
      >
        Status updates
      </h2>
      {events.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">
          No status updates have been recorded yet.
        </p>
      ) : (
        <ol className="mt-4 space-y-4 border-l border-border pl-4">
          {events.map((event, index) => {
            const timestamp = formatOrderTimestamp(event.createdAt);
            return (
              <li
                key={`${event.status}-${event.createdAt}-${String(index)}`}
                className="relative"
              >
                <span
                  className="absolute -left-[21px] top-1.5 size-2.5 rounded-full border-2 border-card bg-primary"
                  aria-hidden="true"
                />
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <p className="text-sm font-medium text-foreground">
                    {ORDER_STATUS_LABELS[event.status]}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <time dateTime={event.createdAt}>{timestamp}</time>
                  </p>
                </div>
                {event.note ? (
                  <p className="mt-1 text-sm text-muted-foreground">
                    {event.note}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
