"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  Package,
  RotateCcw,
  ShoppingBag,
} from "lucide-react";
import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import { ORDER_STATUS_LABELS } from "@crochet-peakz/shared";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { useOptionalCart } from "@/components/cart/cart-provider";
import { Container } from "@/components/container";
import { CopyableValue } from "@/components/orders/copyable-value";
import { OrderReceipt } from "@/components/orders/order-receipt";
import { Button } from "@/components/ui/button";
import { fetchCheckoutOrderStatus } from "@/lib/checkout/client";
import {
  getCancelledCopy,
  getOrderStatusAnnouncement,
  getOrderStatusCopy,
  isFulfillmentStatus,
  isPendingRefundOrder,
  shouldKeepPollingOrder,
} from "@/lib/orders/order-display";

const FAST_POLL_INTERVAL_MS = 2_000;
const FAST_POLL_WINDOW_MS = 30_000;
const SLOW_POLL_INTERVAL_MS = 10_000;
const MAX_POLL_DURATION_MS = 10 * 60 * 1000;

const STRIPE_REDIRECT_SECRET_PARAMS = [
  "payment_intent_client_secret",
  "payment_intent",
  "redirect_status",
] as const;

/** Props for {@link OrderCompleteClient}. */
export interface OrderCompleteClientProps {
  initialOrder: CheckoutOrderStatusDto;
}

/**
 * Post payment status and confirmation view (`/checkout/complete`) meeting
 * Spec 0009 AC-15 and AC-18, and Spec 0010 complete receipt and tracking.
 */
export function OrderCompleteClient({
  initialOrder,
}: OrderCompleteClientProps) {
  const cart = useOptionalCart();
  const [order, setOrder] = useState<CheckoutOrderStatusDto>(initialOrder);
  const [timedOut, setTimedOut] = useState(false);
  const [pollError, setPollError] = useState(false);
  const [announcement, setAnnouncement] = useState(() =>
    getOrderStatusAnnouncement(initialOrder, false),
  );
  const pollStartRef = useRef<number | null>(null);
  const cartClearedRef = useRef(false);
  const lastStatusKeyRef = useRef(
    `${initialOrder.orderStatus}:${initialOrder.paymentStatus}:${initialOrder.refundStatus ?? ""}:${initialOrder.lastPaymentFailure?.message ?? ""}:false`,
  );

  // Strip Stripe redirect secret parameters from the browser URL on mount.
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
  // account mode is ready.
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

  // Announce meaningful status changes in a polite live region.
  useEffect(() => {
    const nextKey = `${order.orderStatus}:${order.paymentStatus}:${order.refundStatus ?? ""}:${order.lastPaymentFailure?.message ?? ""}:${String(timedOut)}`;
    if (nextKey !== lastStatusKeyRef.current) {
      lastStatusKeyRef.current = nextKey;
      setAnnouncement(getOrderStatusAnnouncement(order, timedOut));
    }
  }, [order, timedOut]);

  // Poll 2s for 30s, then 10s up to 10 minutes only while a status can still settle.
  useEffect(() => {
    if (!shouldKeepPollingOrder(order, timedOut)) {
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
            if (shouldKeepPollingOrder(latest, false)) {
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

  const isFulfillment = isFulfillmentStatus(order.orderStatus);
  const isCancelled = order.orderStatus === "CANCELLED";
  const isRefundPending = isPendingRefundOrder(order);
  const isRefunded = order.orderStatus === "REFUNDED";
  const isPendingPayment = order.orderStatus === "PENDING_PAYMENT";
  const isPendingFailure =
    isPendingPayment && order.lastPaymentFailure !== null;
  const fulfillmentCopy = getOrderStatusCopy(order.orderStatus);
  const keepsPolling = shouldKeepPollingOrder(order, timedOut);

  const heading = isCancelled
    ? isRefundPending
      ? "Processing refund"
      : "Order cancelled"
    : isRefunded
      ? "Order refunded"
      : isPendingFailure
        ? "Payment did not go through"
        : isPendingPayment
          ? "Confirming payment"
          : (fulfillmentCopy?.heading ??
            ORDER_STATUS_LABELS[order.orderStatus]);

  const description = isCancelled
    ? getCancelledCopy(order, timedOut)
    : isRefunded
      ? "Your payment has been refunded."
      : isPendingFailure
        ? `Your payment didn't go through: ${
            order.lastPaymentFailure?.message ||
            "Your card could not be charged"
          }`
        : isPendingPayment
          ? timedOut
            ? "Still waiting on payment confirmation. Check back shortly or contact support with your order number."
            : "We're still confirming your payment. This page will update, or check back in a minute."
          : (fulfillmentCopy?.description ?? "");

  const showSuccessIcon = isFulfillment || order.orderStatus === "REFUNDED";
  const showErrorIcon = (isCancelled && !isRefundPending) || isPendingFailure;

  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-2xl space-y-6">
        <Breadcrumbs
          items={[
            { label: "Checkout", href: "/checkout" },
            { label: "Order status" },
          ]}
        />

        {/* Polite status live region. */}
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
              {showSuccessIcon ? (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
                  <CheckCircle2 className="size-6" aria-hidden="true" />
                </div>
              ) : showErrorIcon ? (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive">
                  <AlertCircle className="size-6" aria-hidden="true" />
                </div>
              ) : (
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-secondary text-primary">
                  {keepsPolling ? (
                    <Loader2
                      className="size-6 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : (
                    <Clock className="size-6" aria-hidden="true" />
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <h1 className="font-heading text-2xl font-semibold text-foreground sm:text-3xl">
                  {heading}
                </h1>

                <p className="text-sm text-muted-foreground sm:text-base">
                  {description}
                </p>
                {pollError &&
                !timedOut &&
                shouldKeepPollingOrder(order, false) ? (
                  <p className="text-xs text-muted-foreground">
                    Having trouble refreshing your order status. Still
                    checking...
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1 sm:items-end">
              <span className="text-xs text-muted-foreground">
                Order number
              </span>
              <CopyableValue
                value={order.orderNumber}
                label="Order number"
                mono
              />
            </div>
          </div>

          <div className="mt-6 border-t border-border pt-6">
            <OrderReceipt order={order} />
          </div>

          <div className="mt-6 flex flex-wrap gap-3 border-t border-border pt-6">
            <Button asChild className="min-h-[44px]">
              <Link href={`/orders/${encodeURIComponent(order.orderNumber)}`}>
                <Package className="size-4" aria-hidden="true" />
                <span>Track your order</span>
              </Link>
            </Button>

            {isPendingFailure ? (
              <Button asChild variant="outline" className="min-h-[44px]">
                <Link href="/checkout">
                  <RotateCcw className="size-4" aria-hidden="true" />
                  <span>Try again</span>
                </Link>
              </Button>
            ) : isCancelled ? (
              <Button asChild variant="outline" className="min-h-[44px]">
                <Link href="/cart">
                  <ShoppingBag className="size-4" aria-hidden="true" />
                  <span>Back to cart</span>
                </Link>
              </Button>
            ) : isFulfillment || isRefunded ? (
              <Button asChild variant="outline" className="min-h-[44px]">
                <Link href="/shop">
                  <ShoppingBag className="size-4" aria-hidden="true" />
                  <span>Continue shopping</span>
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
