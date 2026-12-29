"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, ChevronRight, Loader2, Search } from "lucide-react";
import {
  normalizeOrderNumber,
  normalizedOrderNumberInputSchema,
  type OrderSummaryDto,
} from "@crochet-peakz/shared";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { Container } from "@/components/container";
import { EmptyState } from "@/components/empty-state";
import { FormField } from "@/components/form-field";
import { OrderStatusBadge } from "@/components/orders/order-status-badge";
import { PageHeader } from "@/components/page-header";
import { formatPrice } from "@/components/price-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  OrdersApiError,
  fetchOrderDetail,
  fetchRecentOrders,
} from "@/lib/orders/client";
import { formatOrderLocalDate } from "@/lib/orders/order-display";

/** Props for {@link TrackOrderClient}. */
export interface TrackOrderClientProps {
  /** Latest non replaced orders loaded on the server, or null on load failure. */
  initialOrders: OrderSummaryDto[] | null;
}

function lookupErrorMessage(error: unknown): string {
  if (error instanceof OrdersApiError) {
    if (error.status === 400 || error.status === 404) {
      return "We could not find an order with that number for your account.";
    }
    if (error.status === 429) {
      return error.retryAfterSeconds
        ? `Too many requests. Please wait ${String(error.retryAfterSeconds)} seconds and try again.`
        : "Too many requests. Please wait a moment and try again.";
    }
    return "We could not check this order right now. Please try again.";
  }
  return "We could not reach the order service. Check your connection and try again.";
}

/**
 * Track order lookup form and recent orders list (`/track-order`). The lookup
 * verifies access through the customer orders API before navigating to detail.
 */
export function TrackOrderClient({ initialOrders }: TrackOrderClientProps) {
  const router = useRouter();
  const [input, setInput] = useState("");
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [orders, setOrders] = useState<OrderSummaryDto[] | null>(initialOrders);
  const [ordersError, setOrdersError] = useState<string | null>(
    initialOrders === null
      ? "We could not load your recent orders right now."
      : null,
  );
  const [ordersLoading, setOrdersLoading] = useState(false);

  const handleLookup = async (): Promise<void> => {
    const parsed = normalizedOrderNumberInputSchema.safeParse({
      orderNumber: input,
    });
    if (!parsed.success) {
      setLookupError("Enter a valid order number, for example CP-261227-0001.");
      return;
    }
    const normalized = normalizeOrderNumber(input);
    setLookupError(null);
    setLookingUp(true);
    try {
      await fetchOrderDetail(normalized);
      router.push(`/orders/${encodeURIComponent(normalized)}`);
    } catch (error) {
      setLookupError(lookupErrorMessage(error));
    } finally {
      setLookingUp(false);
    }
  };

  const loadRecentOrders = async (): Promise<void> => {
    if (ordersLoading) {
      return;
    }
    setOrdersLoading(true);
    setOrdersError(null);
    try {
      const latest = await fetchRecentOrders();
      setOrders(latest);
    } catch (error) {
      setOrdersError(
        error instanceof OrdersApiError && error.status === 429
          ? error.retryAfterSeconds
            ? `Too many requests. Please wait ${String(error.retryAfterSeconds)} seconds and try again.`
            : "Too many requests. Please wait a moment and try again."
          : "We could not load your recent orders right now.",
      );
    } finally {
      setOrdersLoading(false);
    }
  };

  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-4xl space-y-8">
        <div>
          <Breadcrumbs items={[{ label: "Track your order" }]} />
          <PageHeader
            title="Track your order"
            description="Enter an order number or choose a recent order to see its progress."
            className="pt-4 pb-0"
          />
        </div>

        <section
          className="rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8"
          aria-labelledby="track-order-lookup-heading"
        >
          <h2
            id="track-order-lookup-heading"
            className="font-heading text-lg font-semibold text-foreground"
          >
            Find an order
          </h2>
          <form
            className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-start"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleLookup();
            }}
          >
            <FormField
              label="Order number"
              htmlFor="track-order-number"
              error={lookupError ?? undefined}
              required
              className="flex-1"
            >
              <Input
                type="text"
                value={input}
                onChange={(event) => {
                  setInput(event.target.value);
                  if (lookupError) {
                    setLookupError(null);
                  }
                }}
                placeholder="CP-261227-0001"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                className="min-h-11"
                disabled={lookingUp}
              />
            </FormField>
            <Button
              type="submit"
              className="mt-0 min-h-[44px] sm:mt-7"
              disabled={lookingUp}
              aria-busy={lookingUp}
            >
              {lookingUp ? (
                <Loader2
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Search className="size-4" aria-hidden="true" />
              )}
              <span>{lookingUp ? "Checking order..." : "Track order"}</span>
            </Button>
          </form>
        </section>

        <section aria-labelledby="recent-orders-heading">
          <h2
            id="recent-orders-heading"
            className="font-heading text-xl font-semibold text-foreground"
          >
            Recent orders
          </h2>

          {ordersError ? (
            <div className="mt-4 flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2">
                <AlertCircle
                  className="mt-0.5 size-5 shrink-0 text-destructive"
                  aria-hidden="true"
                />
                <p className="text-sm font-medium text-destructive">
                  {ordersError}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={ordersLoading}
                onClick={() => {
                  void loadRecentOrders();
                }}
              >
                {ordersLoading ? "Loading..." : "Try again"}
              </Button>
            </div>
          ) : null}

          {orders === null ? null : orders.length === 0 ? (
            <div className="mt-4 rounded-xl border border-border bg-card shadow-sm">
              <EmptyState
                heading="No orders yet"
                description="When you place an order, it will appear here so you can track it."
              >
                <Button asChild className="mt-2 min-h-11">
                  <Link href="/shop">Shop now</Link>
                </Button>
              </EmptyState>
            </div>
          ) : (
            <ul className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-sm">
              {orders.map((order) => (
                <li key={order.orderNumber}>
                  <Link
                    href={`/orders/${encodeURIComponent(order.orderNumber)}`}
                    className="flex min-h-11 flex-col gap-3 p-4 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-row sm:items-center sm:justify-between motion-reduce:transition-none"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-foreground">
                          {order.orderNumber}
                        </span>
                        <OrderStatusBadge status={order.orderStatus} />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Placed {formatOrderLocalDate(order.createdAt)}
                      </p>
                    </div>
                    <div className="flex items-center justify-between gap-3 sm:justify-end">
                      <div className="text-left sm:text-right">
                        <p className="text-sm font-semibold tabular-nums text-foreground">
                          {formatPrice(order.total, order.currency)}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {order.itemCount}{" "}
                          {order.itemCount === 1 ? "item" : "items"}
                        </p>
                      </div>
                      <ChevronRight
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Container>
  );
}
