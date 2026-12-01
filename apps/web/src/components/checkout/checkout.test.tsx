import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  CheckoutOrderStatusDto,
  CheckoutPayloadDto,
} from "@crochet-peakz/shared";
import { CurrencyProvider } from "../currency/currency-provider";
import { CheckoutClient } from "./checkout-client";
import { OrderCompleteClient } from "./order-complete-client";

const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockRefresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("../../lib/currency/actions", () => ({
  setCurrency: vi.fn(() => Promise.resolve({ ok: true as const })),
}));

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makePayload(
  overrides?: Partial<{
    emailVerified: boolean;
    paymentMode: "stripe" | "fake" | "disabled";
    prefillAddress: CheckoutPayloadDto["context"]["prefillAddress"];
    quote: Partial<CheckoutPayloadDto["quote"]>;
  }>,
): CheckoutPayloadDto {
  return {
    context: {
      email: "nadia@example.com",
      emailVerified: overrides?.emailVerified ?? true,
      paymentMode: overrides?.paymentMode ?? "fake",
      prefillAddress: overrides?.prefillAddress ?? {
        fullName: "Nadia Rahman",
        phone: "+880 1711-000000",
      },
    },
    quote: {
      currency: "BDT",
      countryCode: "BD",
      lines: [
        {
          productId: "prod-1",
          variantId: "var-1",
          slug: "sunflower-bear",
          title: "Sunflower Amigurumi Bear",
          variantLabel: "Golden Yellow",
          productType: "STANDARD",
          imageUrl: null,
          imageAlt: null,
          unitPriceBdt: 1800,
          unitPriceUsd: 22,
          quantity: 1,
          maxQuantity: 5,
          status: "OK",
          addedAt: "2026-12-01T00:00:00.000Z",
          lineTotal: 1800,
        },
      ],
      subtotal: 1800,
      shipping: { zoneName: "Domestic BD", amount: 170 },
      total: 1970,
      blockers: [],
      adjustments: [],
      ...overrides?.quote,
    },
  };
}

function makeOrderStatus(
  overrides?: Partial<CheckoutOrderStatusDto>,
): CheckoutOrderStatusDto {
  return {
    orderNumber: "CP-261201-0001",
    orderStatus: "CONFIRMED",
    paymentStatus: "PAID",
    currency: "BDT",
    subtotal: 1800,
    shipping: 170,
    total: 1970,
    items: [
      {
        productTitle: "Sunflower Amigurumi Bear",
        variantDescription: "Golden Yellow",
        quantity: 1,
        unitPrice: 1800,
        totalPrice: 1800,
      },
    ],
    lastPaymentFailure: null,
    cancelReason: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

describe("CheckoutClient component", () => {
  beforeEach(() => {
    mockPush.mockReset();
    mockReplace.mockReset();
    mockRefresh.mockReset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders stacked sections in order, validates on Pay with focused error summary, and handles country requote + lowered retention (AC-2, AC-4, AC-5, AC-18)", async () => {
    const user = userEvent.setup();
    const initial = makePayload({
      prefillAddress: { fullName: "Nadia Rahman", phone: "+880 1711-000000" },
      quote: {
        lines: [
          {
            productId: "prod-1",
            variantId: "var-1",
            slug: "sunflower-bear",
            title: "Sunflower Amigurumi Bear",
            variantLabel: "Golden Yellow",
            productType: "STANDARD",
            imageUrl: null,
            imageAlt: null,
            unitPriceBdt: 1800,
            unitPriceUsd: 22,
            quantity: 2,
            maxQuantity: 2,
            status: "LOWERED",
            addedAt: "2026-12-01T00:00:00.000Z",
            lineTotal: 3600,
          },
        ],
        subtotal: 3600,
        total: 3770,
        adjustments: [
          {
            variantId: "var-1",
            title: "Sunflower Amigurumi Bear",
            kind: "LOWERED",
            quantity: 2,
          },
        ],
      },
    });

    const firstLine = initial.quote.lines[0];
    if (!firstLine) {
      throw new Error("Expected initial checkout line");
    }

    const requoteResponse = makePayload({
      quote: {
        countryCode: "CA",
        lines: [
          {
            ...firstLine,
            status: "OK",
          },
        ],
        subtotal: 3600,
        shipping: { zoneName: "International", amount: 2500 },
        total: 6100,
        adjustments: [],
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ data: requoteResponse }))),
    );

    render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={initial}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    // Stacked sections in exact order
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(headings).toEqual([
      "Shipping address",
      "Shipping",
      "Order summary",
      "Order notes",
      "Payment",
    ]);

    expect(
      screen.getByText("Only 2 left, quantity lowered"),
    ).toBeInTheDocument();

    // Press Pay with missing Street address and City -> focused error summary
    await user.click(screen.getByRole("button", { name: /Pay ৳3,770/ }));
    expect(
      await screen.findByText(
        /Please fix the following details before paying:/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Street address:/ }),
    ).toHaveAttribute("href", "#checkout-street-address");
    expect(screen.getByRole("link", { name: /City:/ })).toHaveAttribute(
      "href",
      "#checkout-city",
    );

    // Changing country requotes shipping & total and retains lowered notice in client memory
    await user.selectOptions(screen.getByLabelText(/Country/), "CA");
    expect(await screen.findByText("International")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Pay ৳6,100/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Only 2 left, quantity lowered"),
    ).toBeInTheDocument();
  });

  it("shows email verification resend panel with 429 Retry-After and keeps Pay disabled (AC-3)", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ ok: true }, 200))
        .mockResolvedValueOnce(
          jsonResponse(
            { error: { message: "Too many requests", statusCode: 429 } },
            429,
            { "retry-after": "45" },
          ),
        ),
    );

    render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({ emailVerified: false })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    expect(
      screen.getByText("Verify your email to check out"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Pay ৳1,970/ })).toBeDisabled();

    await user.click(
      screen.getByRole("button", { name: "Resend verification email" }),
    );
    expect(
      await screen.findByText("Check your inbox for a new link"),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Resend verification email" }),
    );
    expect(await screen.findByText(/45 seconds/)).toBeInTheDocument();
  });

  it("handles disabled payments, unavailable shipping, and 409 CHECKOUT_CHANGED drift (AC-5, AC-9, AC-17)", async () => {
    const user = userEvent.setup();
    const disabledView = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({ paymentMode: "disabled" })}
          effectivePaymentMode="disabled"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    expect(screen.getByText("Payments are not set up")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Pay ৳1,970/ })).toBeDisabled();
    disabledView.unmount();

    // Unavailable shipping disables Pay and shows exact message
    const noShippingView = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({
            quote: {
              shipping: null,
              total: null,
              blockers: ["SHIPPING_UNAVAILABLE"],
            },
          })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );
    expect(
      screen.getByText("We can't ship to this country yet"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pay" })).toBeDisabled();
    noShippingView.unmount();

    // Drift 409 updates quote and shows focused drift alert
    const driftedQuote = makePayload({
      quote: {
        subtotal: 2100,
        shipping: { zoneName: "Domestic BD", amount: 170 },
        total: 2270,
      },
    }).quote;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(
            {
              error: {
                message: "Order changed",
                statusCode: 409,
                code: "CHECKOUT_CHANGED",
                details: { quote: driftedQuote },
              },
            },
            409,
          ),
        ),
      ),
    );

    render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({
            prefillAddress: {
              fullName: "Nadia Rahman",
              phone: "+8801711000000",
              streetAddress: "House 12, Road 4",
              city: "Dhaka",
              countryCode: "BD",
            },
          })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your order changed. Review the new total and press Pay again.",
    );
    expect(
      screen.getByRole("button", { name: /Pay ৳2,270/ }),
    ).toBeInTheDocument();
  });
});

describe("OrderCompleteClient component (AC-15)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("strips Stripe secret query params on mount and displays confirmed order in the order currency", async () => {
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.pushState(
      null,
      "",
      "/checkout/complete?order=CP-261201-0001&payment_intent_client_secret=pi_secret_123&payment_intent=pi_123&redirect_status=succeeded",
    );

    render(
      <OrderCompleteClient
        initialOrder={makeOrderStatus({
          currency: "USD",
          subtotal: 22,
          shipping: 20,
          total: 42,
          items: [
            {
              productTitle: "Sunflower Amigurumi Bear",
              variantDescription: "Golden Yellow",
              quantity: 1,
              unitPrice: 22,
              totalPrice: 22,
            },
          ],
        })}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Payment received" }),
    ).toBeInTheDocument();
    expect(screen.getByText("CP-261201-0001")).toBeInTheDocument();
    expect(screen.getByText("$42.00")).toBeInTheDocument();

    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledWith(
        null,
        "",
        "/checkout/complete?order=CP-261201-0001",
      );
    });
    expect(window.location.search).toBe("?order=CP-261201-0001");
  });

  it("renders exact copy and polite status announcements for pending failure and every cancelled state", () => {
    const cases: Array<{
      order: CheckoutOrderStatusDto;
      expectedText: string;
      expectedLink?: { name: RegExp; href: string };
    }> = [
      {
        order: makeOrderStatus({
          orderStatus: "PENDING_PAYMENT",
          paymentStatus: "UNPAID",
          lastPaymentFailure: {
            code: "card_declined",
            message: "Card declined",
          },
        }),
        expectedText: "Your payment didn't go through: Card declined",
        expectedLink: { name: /Try again/, href: "/checkout" },
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "REFUNDED",
          cancelReason: "EXPIRED",
        }),
        expectedText:
          "Your payment was refunded because an item sold out while you were paying.",
        expectedLink: { name: /Back to cart/, href: "/cart" },
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          cancelReason: "EXPIRED",
        }),
        expectedText:
          "This order expired before payment finished. Your cart still has your items.",
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          cancelReason: "PAYMENT_FAILED",
        }),
        expectedText:
          "Your payment was cancelled. Your cart still has your items.",
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          cancelReason: "REPLACED",
        }),
        expectedText: "This order was replaced by a newer checkout.",
      },
    ];

    for (const testCase of cases) {
      const view = render(
        <OrderCompleteClient initialOrder={testCase.order} />,
      );
      expect(screen.getByRole("status")).toHaveTextContent(
        testCase.expectedText,
      );
      expect(
        screen.getAllByText(testCase.expectedText).length,
      ).toBeGreaterThanOrEqual(2);
      if (testCase.expectedLink) {
        expect(
          screen.getByRole("link", { name: testCase.expectedLink.name }),
        ).toHaveAttribute("href", testCase.expectedLink.href);
      }
      view.unmount();
    }
  });
});
