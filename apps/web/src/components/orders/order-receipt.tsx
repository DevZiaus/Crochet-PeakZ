import Link from "next/link";
import {
  PAYMENT_GATEWAY_LABELS,
  type OrderAddress,
} from "@crochet-peakz/shared";
import { ProductImage } from "@/components/product-image";
import { formatPrice } from "@/components/price-display";
import { PaymentStatusBadge } from "@/components/orders/order-status-badge";
import {
  formatOrderDate,
  formatOrderDeliveryWindow,
  formatOrderTimestamp,
  shouldShowEstimatedDelivery,
  type OrderReceiptData,
} from "@/lib/orders/order-display";

/** Props for {@link OrderReceipt}. */
export interface OrderReceiptProps {
  /** Order data from checkout complete or order tracking. */
  order: OrderReceiptData;
  /** Additional classes for the receipt wrapper. */
  className?: string;
}

function formatAddressLines(address: OrderAddress): string[] {
  const locality = [address.city, address.stateDivision, address.postalCode]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(", ");
  return [
    address.fullName,
    address.streetAddress,
    locality,
    address.countryName,
    address.phone,
  ].filter((line) => line.length > 0);
}

/**
 * Full customer safe receipt shared by checkout complete and order tracking.
 * Hides the shipping address for digital only orders and hides delivery dates
 * for digital only, pending, cancelled, and refunded orders.
 */
export function OrderReceipt({ order, className }: OrderReceiptProps) {
  const deliveryWindow = shouldShowEstimatedDelivery(order)
    ? formatOrderDeliveryWindow(
        order.estimatedDeliveryMin,
        order.estimatedDeliveryMax,
      )
    : null;
  const shippingAddress =
    !order.digitalOnly && order.shippingAddress ? order.shippingAddress : null;
  const addressLines = shippingAddress
    ? formatAddressLines(shippingAddress)
    : [];
  const paidLabel = formatOrderTimestamp(order.paidAt);
  const notes = order.notes?.trim();

  return (
    <div className={className}>
      <div className="grid gap-4 sm:grid-cols-2">
        <section
          className="rounded-lg border border-border bg-surface p-4"
          aria-labelledby="order-payment-summary-heading"
        >
          <h2
            id="order-payment-summary-heading"
            className="font-heading text-base font-semibold text-foreground"
          >
            Payment summary
          </h2>
          <dl className="mt-3 space-y-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-muted-foreground">Payment method</dt>
              <dd className="font-medium text-foreground">
                {PAYMENT_GATEWAY_LABELS[order.paymentGateway]}
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-muted-foreground">Payment status</dt>
              <dd>
                <PaymentStatusBadge status={order.paymentStatus} />
              </dd>
            </div>
            {paidLabel ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-muted-foreground">Paid</dt>
                <dd className="font-medium text-foreground">
                  <time dateTime={order.paidAt ?? undefined}>{paidLabel}</time>
                </dd>
              </div>
            ) : null}
          </dl>
        </section>

        {deliveryWindow ? (
          <section
            className="rounded-lg border border-border bg-surface p-4"
            aria-labelledby="order-delivery-heading"
          >
            <h2
              id="order-delivery-heading"
              className="font-heading text-base font-semibold text-foreground"
            >
              Estimated delivery
            </h2>
            <p className="mt-3 text-sm font-medium text-foreground">
              {order.estimatedDeliveryMin && order.estimatedDeliveryMax ? (
                <>
                  <time dateTime={order.estimatedDeliveryMin}>
                    {formatOrderDate(order.estimatedDeliveryMin)}
                  </time>
                  {order.estimatedDeliveryMin !== order.estimatedDeliveryMax ? (
                    <>
                      {" to "}
                      <time dateTime={order.estimatedDeliveryMax}>
                        {formatOrderDate(order.estimatedDeliveryMax)}
                      </time>
                    </>
                  ) : null}
                </>
              ) : (
                deliveryWindow
              )}
            </p>
          </section>
        ) : null}

        {addressLines.length > 0 && shippingAddress ? (
          <section
            className="rounded-lg border border-border bg-surface p-4"
            aria-labelledby="order-shipping-address-heading"
          >
            <h2
              id="order-shipping-address-heading"
              className="font-heading text-base font-semibold text-foreground"
            >
              Shipping address
            </h2>
            <address className="mt-3 space-y-0.5 text-sm not-italic text-foreground">
              {addressLines.map((line, index) => (
                <p
                  key={`${line}-${String(index)}`}
                  className={index === 0 ? "font-medium" : undefined}
                >
                  {line}
                </p>
              ))}
            </address>
          </section>
        ) : null}

        {notes ? (
          <section
            className="rounded-lg border border-border bg-surface p-4"
            aria-labelledby="order-notes-heading"
          >
            <h2
              id="order-notes-heading"
              className="font-heading text-base font-semibold text-foreground"
            >
              Order notes
            </h2>
            <p className="mt-3 whitespace-pre-line text-sm text-foreground">
              {notes}
            </p>
          </section>
        ) : null}
      </div>

      <div className="mt-6 border-t border-border pt-6">
        <h2 className="mb-4 font-heading text-lg font-semibold text-foreground">
          Order summary
        </h2>

        <ul className="divide-y divide-border">
          {order.items.map((item, index) => {
            const unitPrice = Number(item.unitPrice);
            const totalPrice = Number(item.totalPrice);
            return (
              <li
                key={`${item.productTitle}-${String(index)}`}
                className="flex items-start gap-4 py-4 first:pt-0 last:pb-0"
              >
                <div className="relative size-16 shrink-0 overflow-hidden rounded-md border border-border bg-muted">
                  <ProductImage
                    src={item.imageUrl}
                    alt={item.productTitle}
                    sizes="64px"
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  {item.productSlug ? (
                    <Link
                      href={`/shop/${encodeURIComponent(item.productSlug)}`}
                      className="inline-flex min-h-11 items-center font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {item.productTitle}
                    </Link>
                  ) : (
                    <p className="flex min-h-11 items-center font-medium text-foreground">
                      {item.productTitle}
                    </p>
                  )}
                  {item.variantDescription ? (
                    <p className="text-xs text-muted-foreground sm:text-sm">
                      {item.variantDescription}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground sm:text-sm">
                    Qty {item.quantity} at{" "}
                    {formatPrice(unitPrice, order.currency)} each
                  </p>
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground sm:text-base">
                  {formatPrice(totalPrice, order.currency)}
                </span>
              </li>
            );
          })}
        </ul>

        <dl className="mt-4 space-y-2 border-t border-border pt-4 text-sm sm:text-base">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Subtotal</dt>
            <dd className="font-medium tabular-nums text-foreground">
              {formatPrice(order.subtotal, order.currency)}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">Shipping</dt>
            <dd className="font-medium tabular-nums text-foreground">
              {formatPrice(order.shipping, order.currency)}
            </dd>
          </div>
          {order.discount > 0 ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">Discount</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {formatPrice(order.discount, order.currency)}
              </dd>
            </div>
          ) : null}
          <div className="flex items-baseline justify-between gap-4 border-t border-border pt-3 text-lg font-semibold">
            <dt className="font-heading text-foreground">Total</dt>
            <dd className="tabular-nums text-foreground">
              {formatPrice(order.total, order.currency)}
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}
