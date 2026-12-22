import { CheckoutSkeleton } from "@/components/checkout/checkout-skeleton";

/** Loading fallback shown while `/checkout` loads server data. */
export default function CheckoutLoading() {
  return <CheckoutSkeleton />;
}
