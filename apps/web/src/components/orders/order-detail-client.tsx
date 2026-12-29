"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  Clock,
  Loader2,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import type { OrderDetailDto } from "@crochet-peakz/shared";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { Container } from "@/components/container";
import { CopyableValue } from "@/components/orders/copyable-value";
import { OrderReceipt } from "@/components/orders/order-receipt";
import { OrderStatusBadge } from "@/components/orders/order-status-badge";
import { OrderStatusEvents } from "@/components/orders/order-status-events";
import { OrderStepper } from "@/components/orders/order-stepper";
import { ShipmentCard } from "@/components/orders/shipment-card";
import { Button } from "@/components/ui/button";
import { OrdersApiError, fetchOrderDetail } from "@/lib/orders/client";
import {
  getCancelledCopy,
  getOrderStatusAnnouncement,
  getOrderStatusCopy,
  isFulfillmentStatus,
  isPendingRefundOrder,
  shouldAutoPollOrder,
} from "@/lib/orders/order-display";
import { cn } from "@/lib/utils";

const FAST_POLL_INTERVAL_MS = 2_000;
const FAST_POLL_WINDOW_MS = 30_000;
const SLOW_POLL_INTERVAL_MS = 10_000;

/** Props for {@link OrderDetailClient}. */
export interface OrderDetailClientProps {
  initialOrder: OrderDetailDto;
}

function statusKey(order: OrderDetailDto): string {
  return `${order.orderStatus}:${order.paymentStatus}:${order.refundStatus ?? ""}:${order.lastPaymentFailure?.message ?? ""}`;
}

function refreshErrorMessage(error: unknown): string {
  if (error instanceof OrdersApiError && error.status === 429) {
    return error.retryAfterSeconds
      ? `Too many requests. Please wait ${String(error.retryAfterSeconds)} seconds and try again.`
      : "Too many requests. Please wait a moment and try again.";
  }
  return "We could not refresh this order right now. Your current details are still shown.";
}

/**
 * Order tracking detail (`/orders/[orderNumber]`) with manual refresh,
 * conditional auto polling, status banners or fulfillment stepper, shipment
 * card, chronological events, and full receipt.
 */
export function OrderDetailClient({ initialOrder }: OrderDetailClientProps) {
  const [order, setOrder] = useState<OrderDetailDto>(initialOrder);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState(() =>
    getOrderStatusAnnouncement(initialOrder, false),
  );
  const pollStartRef = useRef<number | null>(null);
  const lastStatusKeyRef = useRef(statusKey(initialOrder));

  useEffect(() => {
    const nextKey = statusKey(order);
    if (nextKey !== lastStatusKeyRef.current) {
      lastStatusKeyRef.current = nextKey;
      setAnnouncement(getOrderStatusAnnouncement(order, false));
    }
  }, [order]);

  // Auto poll only while payment confirmation or a late refund can still change.
  useEffect(() => {
    if (!shouldAutoPollOrder(order)) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    pollStartRef.current ??= Date.now();

    const scheduleNext = (): void => {
      const startedAt = pollStartRef.current ?? Date.now();
      const elapsed = Date.now() - startedAt;
      const delay =
        elapsed < FAST_POLL_WINDOW_MS
          ? FAST_POLL_INTERVAL_MS
          : SLOW_POLL_INTERVAL_MS;

      timerId = setTimeout(() => {
        void (async () => {
          try {
            const latest = await fetchOrderDetail(order.orderNumber);
            if (cancelled) {
              return;
            }
            setOrder(latest);
            if (shouldAutoPollOrder(latest)) {
              scheduleNext();
            }
          } catch {
            if (!cancelled) {
              scheduleNext();
            }
          }
        })();
      }, delay);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [order]);

  const refreshStatus = async (): Promise<void> => {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    try {
      const latest = await fetchOrderDetail(order.orderNumber);
      const nextKey = statusKey(latest);
      const changed = nextKey !== lastStatusKeyRef.current;
      setOrder(latest);
      if (changed) {
        lastStatusKeyRef.current = nextKey;
        setAnnouncement(getOrderStatusAnnouncement(latest, false));
      } else {
        setAnnouncement("Order status refreshed.");
      }
      setRefreshError(null);
    } catch (error) {
      const message = refreshErrorMessage(error);
      setRefreshError(message);
      setAnnouncement(message);
    } finally {
      setRefreshing(false);
    }
  };

  const isFulfillment = isFulfillmentStatus(order.orderStatus);
  const isPendingPayment = order.orderStatus === "PENDING_PAYMENT";
  const isCancelled = order.orderStatus === "CANCELLED";
  const isRefunded = order.orderStatus === "REFUNDED";
  const isPendingFailure =
    isPendingPayment && order.lastPaymentFailure !== null;
  const isRefundPending = isPendingRefundOrder(order);
  const fulfillmentCopy = getOrderStatusCopy(order.orderStatus);

  let bannerHeading = "";
  let bannerDescription = "";
  let bannerTone = "neutral";
  let BannerIcon = Clock;
  if (isPendingPayment) {
    if (isPendingFailure) {
      bannerHeading = "Payment did not go through";
      bannerDescription = `Your payment didn't go through: ${
        order.lastPaymentFailure?.message || "Your card could not be charged"
      }`;
      bannerTone = "destructive";
      BannerIcon = AlertCircle;
    } else {
      bannerHeading = "Waiting for payment";
      bannerDescription =
        "We are waiting for payment confirmation. Refresh this page to check again.";
      BannerIcon = Clock;
    }
  } else if (isCancelled) {
    bannerHeading = isRefundPending ? "Processing refund" : "Order cancelled";
    bannerDescription = getCancelledCopy(order);
    bannerTone = isRefundPending ? "neutral" : "destructive";
    BannerIcon = isRefundPending ? Clock : AlertCircle;
  } else if (isRefunded) {
    bannerHeading = "Order refunded";
    bannerDescription = "Your payment has been refunded.";
    BannerIcon = RotateCcw;
  }

  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-4xl space-y-6">
        <Breadcrumbs
          items={[
            { label: "Track your order", href: "/track-order" },
            { label: order.orderNumber },
          ]}
        />

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
        >
          {announcement}
        </div>

        <section className="rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-2">
              <h1 className="font-heading text-2xl font-semibold text-foreground sm:text-3xl">
                Order tracking
              </h1>
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">Order number</p>
                <CopyableValue
                  value={order.orderNumber}
                  label="Order number"
                  mono
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <OrderStatusBadge status={order.orderStatus} />
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={refreshing}
                aria-busy={refreshing}
                onClick={() => {
                  void refreshStatus();
                }}
              >
                {refreshing ? (
                  <Loader2
                    className="size-4 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : (
                  <RefreshCw className="size-4" aria-hidden="true" />
                )}
                <span>{refreshing ? "Refreshing..." : "Refresh status"}</span>
              </Button>
            </div>
          </div>

          {refreshError ? (
            <div className="mt-5 flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2">
                <AlertCircle
                  className="mt-0.5 size-5 shrink-0 text-destructive"
                  aria-hidden="true"
                />
                <p className="text-sm font-medium text-destructive">
                  {refreshError}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={refreshing}
                  onClick={() => {
                    void refreshStatus();
                  }}
                >
                  Try again
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-11 min-h-11 min-w-11"
                  aria-label="Dismiss refresh error"
                  onClick={() => {
                    setRefreshError(null);
                    setAnnouncement("Refresh error dismissed.");
                  }}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
          ) : null}

          {isFulfillment ? (
            <div className="mt-6 border-t border-border pt-6">
              {fulfillmentCopy ? (
                <p className="text-sm text-muted-foreground">
                  {fulfillmentCopy.description}
                </p>
              ) : null}
              <OrderStepper
                orderStatus={order.orderStatus}
                events={order.statusEvents}
                className="mt-4"
              />
            </div>
          ) : (
            <div
              className={cn(
                "mt-6 rounded-lg border p-4",
                bannerTone === "destructive"
                  ? "border-destructive/30 bg-destructive/10"
                  : "border-border bg-surface",
              )}
            >
              <div className="flex items-start gap-3">
                <BannerIcon
                  className={cn(
                    "mt-0.5 size-5 shrink-0",
                    bannerTone === "destructive"
                      ? "text-destructive"
                      : "text-muted-foreground",
                  )}
                  aria-hidden="true"
                />
                <div className="space-y-1.5">
                  <h2 className="font-heading text-lg font-semibold text-foreground">
                    {bannerHeading}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {bannerDescription}
                  </p>
                  {isPendingPayment && order.isOwner ? (
                    <div className="pt-2">
                      <Button asChild className="min-h-[44px]">
                        <Link href="/checkout">Continue checkout</Link>
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </section>

        <ShipmentCard
          courierName={order.courierName}
          trackingNumber={order.trackingNumber}
          trackingUrl={order.trackingUrl}
        />

        <div className="rounded-xl border border-border bg-card p-6 shadow-sm">
          <OrderStatusEvents events={order.statusEvents} />
        </div>

        <section
          className="rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8"
          aria-labelledby="order-receipt-heading"
        >
          <h2
            id="order-receipt-heading"
            className="font-heading text-lg font-semibold text-foreground"
          >
            Receipt
          </h2>
          <OrderReceipt order={order} className="mt-4" />
        </section>
      </div>
    </Container>
  );
}
