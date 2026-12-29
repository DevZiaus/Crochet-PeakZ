import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { OrderSummaryDto } from "@crochet-peakz/shared";
import { metadata } from "./page";

const { fetchInitialRecentOrders } = vi.hoisted(() => ({
  fetchInitialRecentOrders: vi.fn(),
}));

vi.mock("../../../lib/orders/server", () => ({
  fetchInitialRecentOrders,
}));

vi.mock("../../../components/orders/track-order-client", () => ({
  TrackOrderClient: ({
    initialOrders,
  }: {
    initialOrders: OrderSummaryDto[] | null;
  }) => (
    <div data-testid="track-order-client">
      {initialOrders?.map((order) => order.orderNumber).join(",") ?? "error"}
    </div>
  ),
}));

describe("/track-order page route", () => {
  it("exports noindex metadata and loads recent orders for the client (AC-3, AC-10)", async () => {
    fetchInitialRecentOrders.mockResolvedValue([
      {
        orderNumber: "CP-261227-0001",
      },
    ]);
    const { default: TrackOrderPage } = await import("./page");

    expect(metadata.title).toBe("Track your order");
    expect(metadata.robots).toEqual({ index: false, follow: false });

    const element = await TrackOrderPage();
    render(element);
    expect(screen.getByTestId("track-order-client")).toHaveTextContent(
      "CP-261227-0001",
    );
  });

  it("passes a failed recent orders load through as null (AC-5)", async () => {
    fetchInitialRecentOrders.mockResolvedValue(null);
    const { default: TrackOrderPage } = await import("./page");

    render(await TrackOrderPage());
    expect(screen.getByTestId("track-order-client")).toHaveTextContent("error");
  });
});
