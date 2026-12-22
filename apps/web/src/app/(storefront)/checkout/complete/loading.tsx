import { CheckoutSkeleton } from "@/components/checkout/checkout-skeleton";

/** Loading fallback shown while `/checkout/complete` fetches initial status. */
export default function CheckoutCompleteLoading() {
  return <CheckoutSkeleton />;
}
