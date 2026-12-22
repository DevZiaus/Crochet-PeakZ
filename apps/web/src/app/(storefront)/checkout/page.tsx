import type { Metadata } from "next";
import Link from "next/link";
import { AlertCircle } from "lucide-react";
import { CheckoutClient } from "@/components/checkout/checkout-client";
import { Container } from "@/components/container";
import { Button } from "@/components/ui/button";
import {
  readRuntimeStripePublishableKey,
  resolveWebPaymentMode,
} from "@/lib/checkout/env";
import { fetchInitialCheckout } from "@/lib/checkout/server";
import { getActiveCurrency } from "@/lib/currency/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Checkout",
  robots: { index: false, follow: false },
};

/**
 * Storefront checkout page (Server Component).
 *
 * Reads the active currency, fetches `GET /api/checkout` once on the server,
 * and reads `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` at runtime so `next build`
 * never fails on missing keys. Empty carts are NOT redirected on the server so
 * `CartProvider` can finish any post sign in visitor cart merge on mount.
 */
export default async function CheckoutPage() {
  const activeCurrency = await getActiveCurrency();
  const initialPayload = await fetchInitialCheckout(activeCurrency);

  if (!initialPayload) {
    return (
      <Container className="py-12 sm:py-16">
        <div className="mx-auto max-w-lg rounded-xl border border-border bg-card p-6 text-center shadow-sm">
          <AlertCircle
            className="mx-auto mb-3 size-8 text-destructive"
            aria-hidden="true"
          />
          <h1 className="font-heading text-2xl font-semibold text-foreground">
            Checkout is temporarily unavailable
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            We could not load your checkout details right now. Please try again.
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <Button asChild className="min-h-[44px]">
              <Link href="/checkout">Try again</Link>
            </Button>
            <Button asChild variant="outline" className="min-h-[44px]">
              <Link href="/cart">Back to cart</Link>
            </Button>
          </div>
        </div>
      </Container>
    );
  }

  const publishableKey = readRuntimeStripePublishableKey();
  const effectivePaymentMode = resolveWebPaymentMode(
    initialPayload.context.paymentMode,
    publishableKey,
  );

  return (
    <CheckoutClient
      initialPayload={initialPayload}
      effectivePaymentMode={effectivePaymentMode}
      stripePublishableKey={
        effectivePaymentMode === "stripe" ? publishableKey : null
      }
    />
  );
}
