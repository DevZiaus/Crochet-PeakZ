import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, fireEvent, screen, waitFor } from "@testing-library/react";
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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
            ),
          ),
        expected: /Too many requests\. Please wait a moment/,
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
    expect(list.querySelectorAll("li")).toHaveLength(6);
    const current = list.querySelector('[aria-current="step"]');
    expect(current?.textContent).toContain("Shipped");
    expect(screen.getByText("Handed to courier")).toBeInTheDocument();
    expect(screen.getByText("Status updates")).toBeInTheDocument();
    expect(screen.getByText("Dhaka Courier")).toBeInTheDocument();
    expect(screen.getByText("TRK-123")).toBeInTheDocument();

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
});
