import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { OrderDetailDto } from "@crochet-peakz/shared";
import { metadata } from "./page";

const { fetchInitialOrderDetail } = vi.hoisted(() => ({
  fetchInitialOrderDetail: vi.fn(),
}));

vi.mock("../../../../lib/orders/server", () => ({
  fetchInitialOrderDetail,
}));

vi.mock("../../../../components/orders/order-detail-client", () => ({
  OrderDetailClient: ({ initialOrder }: { initialOrder: OrderDetailDto }) => (
    <div data-testid="order-detail-client">{initialOrder.orderNumber}</div>
  ),
}));

describe("/orders/[orderNumber] page route", () => {
  beforeEach(() => {
    fetchInitialOrderDetail.mockReset();
  });

  it("exports noindex metadata and renders clean not found for missing or invalid orders (AC-9, AC-10)", async () => {
    const { default: OrderDetailPage } = await import("./page");

    expect(metadata.title).toBe("Order tracking");
    expect(metadata.robots).toEqual({ index: false, follow: false });

    const invalid = await OrderDetailPage({
      params: Promise.resolve({ orderNumber: "not-an-order" }),
    });
    render(invalid);
    expect(
      screen.getByRole("heading", { name: "Order not found" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to track order" }),
    ).toHaveAttribute("href", "/track-order");
    expect(fetchInitialOrderDetail).not.toHaveBeenCalled();
    cleanup();

    fetchInitialOrderDetail.mockResolvedValue("not_found");
    render(
      await OrderDetailPage({
        params: Promise.resolve({ orderNumber: "CP-261227-0001" }),
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Order not found" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Back to track order" }),
    ).toHaveAttribute("href", "/track-order");
    expect(fetchInitialOrderDetail).toHaveBeenCalledWith("CP-261227-0001");
    expect(screen.queryByTestId("order-detail-client")).not.toBeInTheDocument();
  });

  it("renders a retry link when the order service is unreachable and normalizes the order number (AC-9)", async () => {
    fetchInitialOrderDetail.mockResolvedValue(null);
    const { default: OrderDetailPage } = await import("./page");

    render(
      await OrderDetailPage({
        params: Promise.resolve({ orderNumber: "  cp-261227-0001  " }),
      }),
    );
    expect(screen.getByText("Could not load order")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Try again" })).toHaveAttribute(
      "href",
      "/orders/CP-261227-0001",
    );
    expect(fetchInitialOrderDetail).toHaveBeenCalledWith("CP-261227-0001");
  });

  it("passes the loaded order to the detail client", async () => {
    fetchInitialOrderDetail.mockResolvedValue({
      orderNumber: "CP-261227-0001",
    });
    const { default: OrderDetailPage } = await import("./page");

    render(
      await OrderDetailPage({
        params: Promise.resolve({ orderNumber: "CP-261227-0001" }),
      }),
    );
    expect(screen.getByTestId("order-detail-client")).toHaveTextContent(
      "CP-261227-0001",
    );
  });
});
