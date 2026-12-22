"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  RotateCcw,
  ShoppingBag,
} from "lucide-react";
import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { useOptionalCart } from "@/components/cart/cart-provider";
import { Container } from "@/components/container";
import { formatPrice } from "@/components/price-display";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fetchCheckoutOrderStatus } from "@/lib/checkout/client";

const FAST_POLL_INTERVAL_MS = 2_000;
const FAST_POLL_WINDOW_MS = 30_000;
const SLOW_POLL_INTERVAL_MS = 10_000;
const MAX_POLL_DURATION_MS = 10 * 60 * 1000;

const STRIPE_REDIRECT_SECRET_PARAMS = [
  "payment_intent_client_secret",
  "payment_intent",
  "redirect_status",
] as const;

function isPendingRefundOrder(order: CheckoutOrderStatusDto): boolean {
  return (
    order.orderStatus === "CANCELLED" &&
    order.paymentStatus === "UNPAID" &&
    order.refundStatus === "PENDING"
  );
}

function shouldKeepPolling(
  order: CheckoutOrderStatusDto,
  timedOut: boolean,
): boolean {
  if (timedOut) {
    return false;
  }
  if (order.orderStatus === "CONFIRMED") {
    return false;
  }
  if (order.orderStatus === "CANCELLED") {
    return isPendingRefundOrder(order);
  }
  if (
    order.orderStatus === "PENDING_PAYMENT" &&
    order.lastPaymentFailure !== null
  ) {
    return false;
  }
  return true;
}

function getCancelledCopy(
  order: CheckoutOrderStatusDto,
  timedOut: boolean,
): string {
  if (order.paymentStatus === "REFUNDED") {
    return "Your payment was refunded because an item sold out while you were paying.";
  }
  if (order.refundStatus === "PENDING") {
    return timedOut
      ? "Your refund is still processing. Check back shortly or contact support with your order number."
      : "We're processing your refund because your order could not be confirmed. This page will update shortly.";
  }
  if (order.refundStatus === "FAILED" || order.refundStatus === "CANCELED") {
    return "We could not complete your automatic refund. Please contact support with your order number.";
  }
  if (order.cancelReason === "PAYMENT_MISMATCH") {
    return "Your payment could not be verified automatically. Please contact support with your order number.";
  }
  if (order.cancelReason === "EXPIRED") {
    return "This order expired before payment finished. Your cart still has your items.";
  }
  if (order.cancelReason === "PAYMENT_FAILED") {
    return "Your payment was cancelled. Your cart still has your items.";
  }
  if (order.cancelReason === "REPLACED") {
    return "This order was replaced by a newer checkout.";
  }
  return "This order was cancelled. Your cart still has your items.";
}

function getStatusAnnouncement(
  order: CheckoutOrderStatusDto,
  timedOut: boolean,
): string {
  if (order.orderStatus === "CONFIRMED") {
    return `Payment received for order ${order.orderNumber}.`;
  }
  if (order.orderStatus === "CANCELLED") {
    return getCancelledCopy(order, timedOut);
  }
  if (order.lastPaymentFailure !== null) {
    const reason =
      order.lastPaymentFailure.message || "Your card could not be charged";
    return `Your payment didn't go through: ${reason}`;
  }
  if (timedOut) {
    return "Still waiting on payment confirmation. Check back shortly or contact support with your order number.";
  }
  return "We're still confirming your payment. This page will update, or check back in a minute.";
}

/** Props for {@link OrderCompleteClient}. */
export interface OrderCompleteClientProps {
  initialOrder: CheckoutOrderStatusDto;
}

/**
 * Post payment status and confirmation view (`/checkout/complete`) meeting
 * Spec 0009 AC-15 and AC-18.
 */
export function OrderCompleteClient({
  initialOrder,
}: OrderCompleteClientProps) {
  const cart = useOptionalCart();
  const [order, setOrder] = useState<CheckoutOrderStatusDto>(initialOrder);
  const [timedOut, setTimedOut] = useState(false);
  const [pollError, setPollError] = useState(false);
  const [announcement, setAnnouncement] = useState(() =>
    getStatusAnnouncement(initialOrder, false),
  );
  const pollStartRef = useRef<number | null>(null);
  const cartClearedRef = useRef(false);
  const lastStatusKeyRef = useRef(
    `${initialOrder.orderStatus}:${initialOrder.paymentStatus}:${initialOrder.refundStatus ?? ""}:${initialOrder.lastPaymentFailure?.message ?? ""}:false`,
  );

  // Strip Stripe redirect secret parameters from the browser URL on mount (AC-15).
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const url = new URL(window.location.href);
    let mutated = false;
    for (const key of STRIPE_REDIRECT_SECRET_PARAMS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        mutated = true;
      }
    }
    if (mutated) {
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState(null, "", nextUrl);
    }
  }, []);

  // Refresh CartProvider and broadcast across tabs once payment confirms and
  // account mode is ready (AC-15).
  useEffect(() => {
    if (
      order.orderStatus === "CONFIRMED" &&
      cart?.mode === "account" &&
      cart.accountReady &&
      !cartClearedRef.current
    ) {
      cartClearedRef.current = true;
      void cart.notifyCartChanged();
    }
  }, [cart, order.orderStatus]);

  // Announce meaningful status changes in a polite live region (AC-15).
  useEffect(() => {
    const nextKey = `${order.orderStatus}:${order.paymentStatus}:${order.refundStatus ?? ""}:${order.lastPaymentFailure?.message ?? ""}:${String(timedOut)}`;
    if (nextKey !== lastStatusKeyRef.current) {
      lastStatusKeyRef.current = nextKey;
      setAnnouncement(getStatusAnnouncement(order, timedOut));
    }
  }, [order, timedOut]);

  // Poll 2s for 30s, then 10s up to 10 minutes until settled (AC-15).
  useEffect(() => {
    if (!shouldKeepPolling(order, timedOut)) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    pollStartRef.current ??= Date.now();

    const scheduleNext = (): void => {
      const startedAt = pollStartRef.current ?? Date.now();
      const elapsed = Date.now() - startedAt;
      if (elapsed >= MAX_POLL_DURATION_MS) {
        if (!cancelled) {
          setTimedOut(true);
        }
        return;
      }

      const delay =
        elapsed < FAST_POLL_WINDOW_MS
          ? FAST_POLL_INTERVAL_MS
          : SLOW_POLL_INTERVAL_MS;

      timerId = setTimeout(() => {
        void (async () => {
          try {
            const latest = await fetchCheckoutOrderStatus(order.orderNumber);
            if (cancelled) {
              return;
            }
            setPollError(false);
            setOrder(latest);
            if (shouldKeepPolling(latest, false)) {
              scheduleNext();
            }
          } catch {
            if (!cancelled) {
              setPollError(true);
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
  }, [order, timedOut]);

  const isConfirmed = order.orderStatus === "CONFIRMED";
  const isRefundPending = isPendingRefundOrder(order);
  const isCancelled = order.orderStatus === "CANCELLED";
  const isPendingFailure =
    order.orderStatus === "PENDING_PAYMENT" &&
    order.lastPaymentFailure !== null;

  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-2xl space-y-6">
        <Breadcrumbs
          items={[
            { label: "Checkout", href: "/checkout" },
            { label: "Order status" },
          ]}
        />

        {/* Polite status live region (AC-15) */}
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
            <div className="flex items-start gap-3.5">
              {isConfirmed ? (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
                  <CheckCircle2 className="size-6" aria-hidden="true" />
                </div>
              ) : (isCancelled && !isRefundPending) || isPendingFailure ? (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive">
                  <AlertCircle className="size-6" aria-hidden="true" />
                </div>
              ) : (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-secondary text-primary">
                  {timedOut ? (
                    <Clock className="size-6" aria-hidden="true" />
                  ) : (
                    <Loader2
                      className="size-6 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <h1 className="font-heading text-2xl font-semibold text-foreground sm:text-3xl">
                  {isConfirmed
                    ? "Payment received"
                    : isRefundPending
                      ? "Processing refund"
                      : isCancelled
                        ? "Order cancelled"
                        : isPendingFailure
                          ? "Payment did not go through"
                          : "Confirming payment"}
                </h1>

                <p className="text-sm text-muted-foreground sm:text-base">
                  {isConfirmed ? (
                    <>
                      Thank you for your order. Your handmade pieces are
                      confirmed.
                    </>
                  ) : isCancelled ? (
                    getCancelledCopy(order, timedOut)
                  ) : isPendingFailure ? (
                    <>
                      Your payment didn&apos;t go through:{" "}
                      {order.lastPaymentFailure?.message ||
                        "Your card could not be charged"}
                    </>
                  ) : timedOut ? (
                    "Still waiting on payment confirmation. Check back shortly or contact support with your order number."
                  ) : (
                    "We're still confirming your payment. This page will update, or check back in a minute."
                  )}
                </p>
                {pollError && !timedOut && shouldKeepPolling(order, false) ? (
                  <p className="text-xs text-muted-foreground">
                    Having trouble refreshing your order status. Still
                    checking...
                  </p>
                ) : null}
              </div>
            </div>

            <Badge
              variant="secondary"
              className="w-fit shrink-0 font-mono text-xs"
            >
              {order.orderNumber}
            </Badge>
          </div>

          {/* Itemized order summary in the order's currency (AC-15) */}
          <div className="mt-6 border-t border-border pt-6">
            <h2 className="mb-4 font-heading text-lg font-semibold text-foreground">
              Order summary
            </h2>

            <ul className="divide-y divide-border">
              {order.items.map((item, index) => (
                <li
                  key={`${item.productTitle}-${String(index)}`}
                  className="flex items-start justify-between gap-4 py-3 first:pt-0"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium text-foreground">
                      {item.productTitle}
                    </p>
                    {item.variantDescription ? (
                      <p className="text-xs text-muted-foreground sm:text-sm">
                        {item.variantDescription}
                      </p>
                    ) : null}
                    <p className="text-xs text-muted-foreground sm:text-sm">
                      Qty {item.quantity} ·{" "}
                      {formatPrice(item.unitPrice, order.currency)} each
                    </p>
                  </div>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground sm:text-base">
                    {formatPrice(item.totalPrice, order.currency)}
                  </span>
                </li>
              ))}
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
              <div className="flex items-baseline justify-between gap-4 border-t border-border pt-3 text-lg font-semibold">
                <dt className="font-heading text-foreground">Total</dt>
                <dd className="tabular-nums text-foreground">
                  {formatPrice(order.total, order.currency)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="mt-6 flex flex-wrap gap-3 border-t border-border pt-6">
            {isConfirmed ? (
              <Button asChild className="min-h-[44px]">
                <Link href="/shop">
                  <ShoppingBag className="size-4" aria-hidden="true" />
                  <span>Continue shopping</span>
                </Link>
              </Button>
            ) : isPendingFailure ? (
              <Button asChild className="min-h-[44px]">
                <Link href="/checkout">
                  <RotateCcw className="size-4" aria-hidden="true" />
                  <span>Try again</span>
                </Link>
              </Button>
            ) : isCancelled ? (
              <Button asChild className="min-h-[44px]">
                <Link href="/cart">
                  <ShoppingBag className="size-4" aria-hidden="true" />
                  <span>Back to cart</span>
                </Link>
              </Button>
            ) : (
              <Button asChild variant="outline" className="min-h-[44px]">
                <Link href="/shop">Continue browsing</Link>
              </Button>
            )}
          </div>
        </section>
      </div>
    </Container>
  );
}
