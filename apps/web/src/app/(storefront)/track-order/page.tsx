import type { Metadata } from "next";
import { TrackOrderClient } from "@/components/orders/track-order-client";
import { fetchInitialRecentOrders } from "@/lib/orders/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Track your order",
  robots: { index: false, follow: false },
};

/**
 * Signed in order tracking lookup page (`/track-order`). Loads the latest
 * recent orders on the server and lets the visitor look up any owned order.
 */
export default async function TrackOrderPage() {
  const initialOrders = await fetchInitialRecentOrders();
  return <TrackOrderClient initialOrders={initialOrders} />;
}
