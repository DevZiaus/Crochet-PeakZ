import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertCircle } from "lucide-react";
import { orderNumberParamSchema } from "@crochet-peakz/shared";
import { OrderCompleteClient } from "@/components/checkout/order-complete-client";
import { Container } from "@/components/container";
import { Button } from "@/components/ui/button";
import { fetchInitialOrderStatus } from "@/lib/checkout/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Order status",
  robots: { index: false, follow: false },
};

interface CheckoutCompletePageProps {
  searchParams: Promise<{ order?: string }>;
}

/**
 * Post payment status page (`/checkout/complete?order=<orderNumber>`).
 * Returns Next.js `notFound()` when the order number is missing, malformed,
 * unknown, or belongs to another customer (AC-15).
 */
export default async function CheckoutCompletePage({
  searchParams,
}: CheckoutCompletePageProps) {
  const { order: orderParam } = await searchParams;
  const parsed = orderNumberParamSchema.safeParse({
    orderNumber: orderParam ?? "",
  });
  if (!parsed.success) {
    notFound();
  }

  const initialOrder = await fetchInitialOrderStatus(parsed.data.orderNumber);
  if (initialOrder === "not_found") {
    notFound();
  }

  if (!initialOrder) {
    return (
      <Container className="py-12 sm:py-16">
        <div className="mx-auto max-w-lg rounded-xl border border-border bg-card p-6 text-center shadow-sm">
          <AlertCircle
            className="mx-auto mb-3 size-8 text-destructive"
            aria-hidden="true"
          />
          <h1 className="font-heading text-2xl font-semibold text-foreground">
            Could not check order status
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            We could not reach the order service right now. Refresh this page in
            a moment.
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <Button asChild className="min-h-[44px]">
              <Link
                href={`/checkout/complete?order=${encodeURIComponent(parsed.data.orderNumber)}`}
              >
                Refresh status
              </Link>
            </Button>
          </div>
        </div>
      </Container>
    );
  }

  return <OrderCompleteClient initialOrder={initialOrder} />;
}
