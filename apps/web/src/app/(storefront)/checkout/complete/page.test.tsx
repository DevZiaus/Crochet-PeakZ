import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { CheckoutOrderStatusDto } from "@crochet-peakz/shared";
import { metadata } from "./page";

const { fetchInitialOrderStatus, notFoundMock } = vi.hoisted(() => ({
  fetchInitialOrderStatus: vi.fn(),
  notFoundMock: vi.fn((): never => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/navigation", () => ({
  notFound: notFoundMock,
}));

vi.mock("../../../../lib/checkout/server", () => ({
  fetchInitialOrderStatus,
}));

vi.mock("../../../../components/checkout/order-complete-client", () => ({
  OrderCompleteClient: ({
    initialOrder,
  }: {
    initialOrder: CheckoutOrderStatusDto;
  }) => (
    <div data-testid="order-complete-client">{initialOrder.orderNumber}</div>
  ),
}));

describe("/checkout/complete page route", () => {
  beforeEach(() => {
    fetchInitialOrderStatus.mockReset();
    notFoundMock.mockClear();
  });

  it("exports noindex metadata and renders the complete client for a valid order (AC-1, AC-10)", async () => {
    fetchInitialOrderStatus.mockResolvedValue({
      orderNumber: "CP-261227-0001",
    });
    const { default: CheckoutCompletePage } = await import("./page");

    expect(metadata.title).toBe("Order status");
    expect(metadata.robots).toEqual({ index: false, follow: false });

    render(
      await CheckoutCompletePage({
        searchParams: Promise.resolve({ order: "CP-261227-0001" }),
      }),
    );
    expect(screen.getByTestId("order-complete-client")).toHaveTextContent(
      "CP-261227-0001",
    );
    expect(fetchInitialOrderStatus).toHaveBeenCalledWith("CP-261227-0001");
  });

  it("calls notFound for missing, malformed, and unknown order numbers (AC-9)", async () => {
    const { default: CheckoutCompletePage } = await import("./page");

    await expect(
      CheckoutCompletePage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFoundMock).toHaveBeenCalledTimes(1);
    expect(fetchInitialOrderStatus).not.toHaveBeenCalled();

    await expect(
      CheckoutCompletePage({
        searchParams: Promise.resolve({ order: "not-an-order" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(fetchInitialOrderStatus).not.toHaveBeenCalled();

    fetchInitialOrderStatus.mockResolvedValue("not_found");
    await expect(
      CheckoutCompletePage({
        searchParams: Promise.resolve({ order: "CP-261227-0001" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("shows a refresh status link when the order service is unreachable (AC-1)", async () => {
    fetchInitialOrderStatus.mockResolvedValue(null);
    const { default: CheckoutCompletePage } = await import("./page");

    render(
      await CheckoutCompletePage({
        searchParams: Promise.resolve({ order: "CP-261227-0001" }),
      }),
    );
    expect(
      screen.getByText("Could not check order status"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Refresh status" }),
    ).toHaveAttribute("href", "/checkout/complete?order=CP-261227-0001");
  });
});
