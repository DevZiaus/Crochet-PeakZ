import { ExternalLink, Truck } from "lucide-react";
import { CopyableValue } from "@/components/orders/copyable-value";
import { sanitizeTrackingUrlForDisplay } from "@/lib/orders/order-display";

/** Props for {@link ShipmentCard}. */
export interface ShipmentCardProps {
  courierName: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
}

/** Shipment card with carrier, copyable tracking number, and safe link. */
export function ShipmentCard({
  courierName,
  trackingNumber,
  trackingUrl,
}: ShipmentCardProps) {
  if (!courierName && !trackingNumber && !trackingUrl) {
    return null;
  }
  const safeUrl = sanitizeTrackingUrlForDisplay(trackingUrl);

  return (
    <section
      className="rounded-xl border border-border bg-card p-6 shadow-sm"
      aria-labelledby="shipment-heading"
    >
      <div className="flex items-center gap-2">
        <Truck className="size-5 text-muted-foreground" aria-hidden="true" />
        <h2
          id="shipment-heading"
          className="font-heading text-lg font-semibold text-foreground"
        >
          Shipment
        </h2>
      </div>
      <dl className="mt-4 space-y-3 text-sm">
        {courierName ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-muted-foreground">Carrier</dt>
            <dd className="font-medium text-foreground">{courierName}</dd>
          </div>
        ) : null}
        {trackingNumber ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <dt className="text-muted-foreground">Tracking number</dt>
            <dd>
              <CopyableValue
                value={trackingNumber}
                label="Tracking number"
                mono
              />
            </dd>
          </div>
        ) : null}
      </dl>
      {safeUrl ? (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>Track shipment</span>
          <ExternalLink className="size-4" aria-hidden="true" />
        </a>
      ) : null}
    </section>
  );
}
