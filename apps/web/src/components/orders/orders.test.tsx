import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  render,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrderDetailDto, OrderSummaryDto } from "@crochet-peakz/shared";
import { OrderDetailClient } from "./order-detail-client";
import { TrackOrderClient } from "./track-order-client";

const mockPush = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeSummary(overrides?: Partial<OrderSummaryDto>): OrderSummaryDto {
  return {
    orderNumber: "CP-261227-0001",
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
    currency: "BDT",
    total: 1970,
    itemCount: 2,
    createdAt: "2026-12-27T10:00:00.000Z",
    estimatedDeliveryMin: "2027-01-01",
    estimatedDeliveryMax: "2027-01-03",
    ...overrides,
  };
}

function makeDetail(overrides?: Partial<OrderDetailDto>): OrderDetailDto {
  return {
    orderNumber: "CP-261227-0001",
    orderStatus: "SHIPPED",
    paymentStatus: "PAID",
    paymentGateway: "STRIPE",
    currency: "BDT",
    subtotal: 1800,
    shipping: 170,
    discount: 0,
    total: 1970,
    digitalOnly: false,
    isOwner: true,
    shippingAddress: {
      fullName: "Nadia Rahman",
      phone: "+880 1711-000000",
      streetAddress: "House 12, Road 4",
      city: "Dhaka",
      stateDivision: "Dhaka",
      postalCode: "1205",
      countryCode: "BD",
      countryName: "Bangladesh",
    },
    notes: "Gift wrap",
    createdAt: "2026-12-27T10:00:00.000Z",
    paidAt: "2026-12-27T10:05:00.000Z",
    cancelledAt: null,
    cancelReason: null,
    lastPaymentFailure: null,
    refundStatus: null,
    estimatedDeliveryMin: "2027-01-01",
    estimatedDeliveryMax: "2027-01-03",
    courierName: "Dhaka Courier",
    trackingNumber: "TRK-123",
    trackingUrl: "https://tracking.example/TRK-123",
    items: [
      {
        productTitle: "Sunflower Amigurumi Bear",
        variantDescription: "Golden Yellow",
        quantity: 1,
        unitPrice: "1800.00",
        totalPrice: "1800.00",
        isDigital: false,
        imageUrl: null,
        productSlug: "sunflower-amigurumi-bear",
      },
    ],
    statusEvents: [
      {
        status: "PENDING_PAYMENT",
        note: null,
        createdAt: "2026-12-27T10:00:00.000Z",
      },
      {
        status: "CONFIRMED",
        note: null,
        createdAt: "2026-12-27T10:05:00.000Z",
      },
      {
        status: "SHIPPED",
        note: "Handed to courier",
        createdAt: "2026-12-28T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

const originalClipboard = navigator.clipboard;

beforeEach(() => {
  mockPush.mockReset();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(() => Promise.resolve()) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
});

describe("TrackOrderClient", () => {
  it("lists recent orders with status, item count, and order currency total", () => {
    render(
      <TrackOrderClient
        initialOrders={[
          makeSummary(),
          makeSummary({
            orderNumber: "CP-261226-0002",
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
            itemCount: 1,
            currency: "USD",
            total: 25,
          }),
        ]}
      />,
    );

    expect(screen.getByText("CP-261227-0001")).toBeInTheDocument();
    expect(screen.getByText("Confirmed")).toBeInTheDocument();
    expect(screen.getByText("2 items")).toBeInTheDocument();
    expect(screen.getByText("Pending payment")).toBeInTheDocument();
    expect(screen.getByText("1 item")).toBeInTheDocument();
    expect(screen.getAllByText(/^Placed /)).toHaveLength(2);
    expect(
      screen
        .getAllByRole("link")
        .some((link) => link.getAttribute("href") === "/orders/CP-261227-0001"),
    ).toBe(true);
  });

  it("shows an empty state with a shop link", () => {
    render(<TrackOrderClient initialOrders={[]} />);
    expect(screen.getByText("No orders yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Shop now" })).toHaveAttribute(
      "href",
      "/shop",
    );
  });

  it("validates lookup input without clearing it, then normalizes and routes after a 200", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ data: makeDetail() }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<TrackOrderClient initialOrders={[]} />);

    const input = screen.getByLabelText(/Order number/);
    await user.type(input, "not-valid");
    await user.click(screen.getByRole("button", { name: "Track order" }));
    expect(
      screen.getByText(
        "Enter a valid order number, for example CP-261227-0001.",
      ),
    ).toBeInTheDocument();
    expect(input).toHaveValue("not-valid");
    expect(fetchMock).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, "  cp-261227-0001  ");
    await user.click(screen.getByRole("button", { name: "Track order" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/orders/CP-261227-0001",
        expect.objectContaining({ method: "GET" }),
      );
      expect(mockPush).toHaveBeenCalledWith("/orders/CP-261227-0001");
    });
  });

  it("shows inline errors for not accessible, rate limited, and network failures while preserving input", async () => {
    const user = userEvent.setup();
    const inputValue = "  cp-261227-0001  ";

    const cases: Array<{
      response: () => Promise<Response>;
      expected: RegExp;
    }> = [
      {
        response: () =>
          Promise.resolve(
            jsonResponse(
              {
                error: { message: "Order not found.", code: "ORDER_NOT_FOUND" },
              },
              404,
            ),
          ),
        expected: /could not find an order with that number/,
      },
      {
        response: () =>
          Promise.resolve(
            jsonResponse(
              {
                error: { message: "Too many requests.", code: "RATE_LIMITED" },
              },
              429,
              { "retry-after": "12" },
            ),
          ),
        expected: /Too many requests\. Please wait 12 seconds and try again/,
      },
      {
        response: () =>
          Promise.resolve(
            jsonResponse(
              {
                error: {
                  message: "Orders service unavailable.",
                  code: "INTERNAL_ERROR",
                },
              },
              503,
            ),
          ),
        expected: /could not check this order right now/,
      },
      {
        response: () => Promise.reject(new TypeError("Failed to fetch")),
        expected: /could not reach the order service/,
      },
    ];

    for (const testCase of cases) {
      const fetchMock = vi.fn().mockImplementation(testCase.response);
      vi.stubGlobal("fetch", fetchMock);
      mockPush.mockReset();
      const { unmount } = render(<TrackOrderClient initialOrders={[]} />);
      const input = screen.getByLabelText(/Order number/);
      await user.type(input, inputValue);
      await user.click(screen.getByRole("button", { name: "Track order" }));
      expect(await screen.findByText(testCase.expected)).toBeInTheDocument();
      expect(input).toHaveValue(inputValue);
      expect(mockPush).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("retries a failed recent orders load", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ orders: [makeSummary()] }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<TrackOrderClient initialOrders={null} />);
    expect(
      screen.getByText("We could not load your recent orders right now."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("CP-261227-0001")).toBeInTheDocument();
  });
});

describe("OrderDetailClient", () => {
  it("renders six stages with current step, recorded updates, shipment link, and receipt", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    const list = screen.getByRole("list", { name: "Order progress" });
    const items = Array.from(list.querySelectorAll("li"));
    expect(items).toHaveLength(6);
    expect(list.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    const current = list.querySelector('[aria-current="step"]');
    expect(current?.textContent).toContain("Shipped");
    expect(current?.textContent).toContain("Current step");
    // Skipped stages are completed but undated; only recorded stages carry a time.
    expect(items.filter((item) => item.querySelector("time"))).toHaveLength(2);
    const skippedProcessing = items.find((item) =>
      item.textContent?.includes("Processing"),
    );
    expect(skippedProcessing?.getAttribute("aria-current")).toBeNull();
    expect(skippedProcessing?.querySelector("time")).toBeNull();
    expect(screen.getByText("Handed to courier")).toBeInTheDocument();
    expect(screen.getByText("Status updates")).toBeInTheDocument();
    expect(screen.getByText("Dhaka Courier")).toBeInTheDocument();
    expect(screen.getByText("TRK-123")).toBeInTheDocument();
    expect(screen.getByText("Estimated delivery")).toBeInTheDocument();
    expect(screen.getByText("Subtotal")).toBeInTheDocument();
    expect(screen.queryByText("Discount")).not.toBeInTheDocument();

    const trackingLink = screen.getByRole("link", { name: /Track shipment/ });
    expect(trackingLink).toHaveAttribute(
      "href",
      "https://tracking.example/TRK-123",
    );
    expect(trackingLink).toHaveAttribute("target", "_blank");
    expect(trackingLink).toHaveAttribute("rel", "noopener noreferrer");

    expect(
      screen.getByRole("link", { name: "Sunflower Amigurumi Bear" }),
    ).toHaveAttribute("href", "/shop/sunflower-amigurumi-bear");
    expect(screen.getByText("Gift wrap")).toBeInTheDocument();
    expect(screen.queryByText("Cash on Delivery")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy Tracking number" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("TRK-123");
    });
    expect(
      await screen.findByText("Tracking number copied."),
    ).toBeInTheDocument();

    // The copied state resets so the button returns to its Copy label,
    // and a repeat copy announces the value again (AC-10).
    await waitFor(
      () => {
        expect(
          screen.getByRole("button", { name: "Copy Tracking number" }),
        ).toBeInTheDocument();
      },
      { timeout: 4000 },
    );
    expect(writeText).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy Tracking number" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2);
    });
    expect(
      await screen.findByText("Tracking number copied."),
    ).toBeInTheDocument();
  });

  it("shows pending payment banner with owner only Continue checkout", () => {
    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          orderStatus: "PENDING_PAYMENT",
          paymentStatus: "UNPAID",
          paidAt: null,
          statusEvents: [],
        })}
      />,
    );
    expect(screen.getByText("Waiting for payment")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Continue checkout" }),
    ).toHaveAttribute("href", "/checkout");
    expect(
      screen.queryByRole("list", { name: "Order progress" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Estimated delivery")).not.toBeInTheDocument();
    expect(
      screen.getByText("No status updates have been recorded yet."),
    ).toBeInTheDocument();
  });

  it("shows recorded status updates while hiding estimated delivery for pending orders (AC-7)", () => {
    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          orderStatus: "PENDING_PAYMENT",
          paymentStatus: "UNPAID",
          paidAt: null,
          statusEvents: [
            {
              status: "PENDING_PAYMENT",
              note: null,
              createdAt: "2026-12-27T10:00:00.000Z",
            },
          ],
        })}
      />,
    );
    expect(screen.getByText("Waiting for payment")).toBeInTheDocument();
    expect(screen.queryByText("Estimated delivery")).not.toBeInTheDocument();
    expect(
      screen
        .getByText("Status updates")
        .closest("section")
        ?.querySelectorAll("li"),
    ).toHaveLength(1);
  });

  it.each([
    {
      label: "cancelled expired order",
      overrides: {
        orderStatus: "CANCELLED" as const,
        paymentStatus: "UNPAID" as const,
        cancelReason: "EXPIRED" as const,
        refundStatus: null,
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
        statusEvents: [
          {
            status: "PENDING_PAYMENT" as const,
            note: null,
            createdAt: "2026-12-27T10:00:00.000Z",
          },
          {
            status: "CANCELLED" as const,
            note: "payment window expired",
            createdAt: "2026-12-27T10:15:00.000Z",
          },
        ],
      },
      heading: "Order cancelled",
      description:
        "This order expired before payment finished. Your cart still has your items.",
      eventNote: "payment window expired",
    },
    {
      label: "refunded order",
      overrides: {
        orderStatus: "REFUNDED" as const,
        paymentStatus: "REFUNDED" as const,
        refundStatus: "SUCCEEDED" as const,
        statusEvents: [
          {
            status: "PENDING_PAYMENT" as const,
            note: null,
            createdAt: "2026-12-27T10:00:00.000Z",
          },
          {
            status: "REFUNDED" as const,
            note: "Refund processed",
            createdAt: "2026-12-27T11:00:00.000Z",
          },
        ],
      },
      heading: "Order refunded",
      description: "Your payment has been refunded.",
      eventNote: "Refund processed",
    },
  ])(
    "shows the $label banner, hides fulfillment and delivery, and still renders status updates (AC-7)",
    ({ overrides, heading, description, eventNote }) => {
      render(<OrderDetailClient initialOrder={makeDetail(overrides)} />);
      expect(screen.getByText(heading)).toBeInTheDocument();
      expect(screen.getAllByText(description).length).toBeGreaterThan(0);
      expect(
        screen.queryByRole("list", { name: "Order progress" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Estimated delivery")).not.toBeInTheDocument();
      expect(screen.getByText("Status updates")).toBeInTheDocument();
      expect(screen.getByText(eventNote)).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "Continue checkout" }),
      ).not.toBeInTheDocument();
    },
  );

  it("shows discount only when positive and hides shipping address for digital only orders (AC-1, AC-6)", () => {
    const { unmount } = render(
      <OrderDetailClient
        initialOrder={makeDetail({ discount: 150, total: 1820 })}
      />,
    );
    expect(screen.getByText("Discount")).toBeInTheDocument();
    expect(screen.getByText("−৳150")).toBeInTheDocument();
    expect(screen.getByText("Shipping address")).toBeInTheDocument();
    unmount();

    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          digitalOnly: true,
          shippingAddress: null,
          notes: null,
          items: [
            {
              productTitle: "Crochet Pattern PDF",
              variantDescription: null,
              quantity: 1,
              unitPrice: "1800.00",
              totalPrice: "1800.00",
              isDigital: true,
              imageUrl: null,
              productSlug: null,
            },
          ],
        })}
      />,
    );
    expect(screen.queryByText("Shipping address")).not.toBeInTheDocument();
    expect(screen.queryByText("Estimated delivery")).not.toBeInTheDocument();
    expect(screen.queryByText("Order notes")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Crochet Pattern PDF" }),
    ).toBeNull();
  });

  it("does not render an external link for an unsafe tracking url (AC-8)", () => {
    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          trackingUrl: "javascript:alert(1)",
        })}
      />,
    );
    expect(screen.getByText("Dhaka Courier")).toBeInTheDocument();
    expect(screen.getByText("TRK-123")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Track shipment/ }),
    ).not.toBeInTheDocument();
  });

  it("hides Continue checkout for an admin viewing another customer's pending order", () => {
    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          orderStatus: "PENDING_PAYMENT",
          paymentStatus: "UNPAID",
          isOwner: false,
          paidAt: null,
        })}
      />,
    );
    expect(
      screen.queryByRole("link", { name: "Continue checkout" }),
    ).not.toBeInTheDocument();
  });

  it("shows cancelled late refund banner and hides the fulfillment bar", () => {
    render(
      <OrderDetailClient
        initialOrder={makeDetail({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          refundStatus: "PENDING",
          cancelReason: null,
        })}
      />,
    );
    expect(screen.getByText("Processing refund")).toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Order progress" }),
    ).not.toBeInTheDocument();
  });

  it("keeps stale order data, announces politely, and offers retry when refresh fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: {
            message: "Orders service unavailable.",
            statusCode: 503,
          },
        },
        503,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(
      (
        await screen.findAllByText(
          "We could not refresh this order right now. Your current details are still shown.",
        )
      ).length,
    ).toBeGreaterThan(0);
    // Existing order data stays rendered.
    expect(screen.getByText("Dhaka Courier")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    const liveRegion = screen.getByRole("status");
    expect(liveRegion).toHaveTextContent(
      "We could not refresh this order right now. Your current details are still shown.",
    );

    await user.click(
      screen.getByRole("button", { name: "Dismiss refresh error" }),
    );
    expect(
      screen.queryByText(
        "We could not refresh this order right now. Your current details are still shown.",
      ),
    ).not.toBeInTheDocument();
  });

  it("refreshes order status from the API", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ data: makeDetail({ orderStatus: "DELIVERED" }) }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/orders/CP-261227-0001",
        expect.objectContaining({ method: "GET" }),
      );
    });
    expect(
      screen
        .getByRole("list", { name: "Order progress" })
        .querySelector('[aria-current="step"]')?.textContent,
    ).toContain("Delivered");
  });

  it("announces when a manual refresh finds no status change (AC-6, AC-10)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ data: makeDetail() }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "Order status refreshed.",
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the 429 retry wait from the header and keeps the current order visible (AC-6, AC-7)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(
          { error: { message: "Too many requests.", code: "RATE_LIMITED" } },
          429,
          { "retry-after": "30" },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(
      (
        await screen.findAllByText(
          "Too many requests. Please wait 30 seconds and try again.",
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("Dhaka Courier")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Too many requests. Please wait 30 seconds and try again.",
    );
  });

  it("auto polls pending payment orders until confirmation and stops for fulfilled orders (AC-6)", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        jsonResponse({
          data: makeDetail({
            orderStatus: "CONFIRMED",
            paidAt: "2026-12-27T10:06:00.000Z",
          }),
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { unmount } = render(
        <OrderDetailClient
          initialOrder={makeDetail({
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
            paidAt: null,
          })}
        />,
      );
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        screen
          .getByRole("list", { name: "Order progress" })
          .querySelector('[aria-current="step"]')?.textContent,
      ).toContain("Confirmed");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      unmount();

      const shippedFetch = vi.fn();
      vi.stubGlobal("fetch", shippedFetch);
      render(<OrderDetailClient initialOrder={makeDetail()} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(shippedFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces a copy failure without marking the value copied (AC-10)", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) },
    });
    render(<OrderDetailClient initialOrder={makeDetail()} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy Order number" }));
    expect(
      await screen.findByText("Could not copy order number."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy Order number" }),
    ).toBeInTheDocument();
  });
});
