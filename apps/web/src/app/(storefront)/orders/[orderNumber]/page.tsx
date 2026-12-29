import type { Metadata } from "next";
import Link from "next/link";
import { AlertCircle, PackageOpen } from "lucide-react";
import { normalizedOrderNumberSchema } from "@crochet-peakz/shared";
import { Container } from "@/components/container";
import { OrderDetailClient } from "@/components/orders/order-detail-client";
import { Button } from "@/components/ui/button";
import { fetchInitialOrderDetail } from "@/lib/orders/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Order tracking",
  robots: { index: false, follow: false },
};

interface OrderDetailPageProps {
  params: Promise<{ orderNumber: string }>;
}

function OrderNotFoundState() {
  return (
    <Container className="py-12 sm:py-16">
      <div className="mx-auto max-w-lg rounded-xl border border-border bg-card p-6 text-center shadow-sm">
        <PackageOpen
          className="mx-auto mb-3 size-8 text-muted-foreground"
          aria-hidden="true"
        />
        <h1 className="font-heading text-2xl font-semibold text-foreground">
          Order not found
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          We could not find this order for your account. Check the order number
          and try again.
        </p>
        <div className="mt-5 flex justify-center">
          <Button asChild className="min-h-[44px]">
            <Link href="/track-order">Back to track order</Link>
          </Button>
        </div>
      </div>
    </Container>
  );
}

/**
 * Signed in order tracking detail page (`/orders/[orderNumber]`). Renders a
 * clean not found state on invalid, missing, or foreign orders.
 */
export default async function OrderDetailPage({
  params,
}: OrderDetailPageProps) {
  const { orderNumber: rawOrderNumber } = await params;
  const parsed = normalizedOrderNumberSchema.safeParse(rawOrderNumber);
  if (!parsed.success) {
    return <OrderNotFoundState />;
  }

  const initialOrder = await fetchInitialOrderDetail(parsed.data);
  if (initialOrder === "not_found") {
    return <OrderNotFoundState />;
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
            Could not load order
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            We could not reach the order service right now. Try again in a
            moment.
          </p>
          <div className="mt-5 flex justify-center">
            <Button asChild className="min-h-[44px]">
              <Link href={`/orders/${encodeURIComponent(parsed.data)}`}>
                Try again
              </Link>
            </Button>
          </div>
        </div>
      </Container>
    );
  }

  return <OrderDetailClient initialOrder={initialOrder} />;
}
