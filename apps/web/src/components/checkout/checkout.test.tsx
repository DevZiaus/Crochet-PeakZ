import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  AuthUser,
  CheckoutOrderStatusDto,
  CheckoutPayloadDto,
} from "@crochet-peakz/shared";
import { SessionProvider } from "../auth/session-provider";
import { CartProvider } from "../cart/cart-provider";
import { CurrencyProvider } from "../currency/currency-provider";
import { useGuestCartStore } from "../../lib/cart/guest-cart-store";
import { CheckoutClient } from "./checkout-client";
import { CheckoutSkeleton } from "./checkout-skeleton";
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
  const paymentStatus = overrides?.paymentStatus ?? "PAID";
  const paidAt = paymentStatus === "PAID" ? "2026-12-01T10:05:00.000Z" : null;
  return {
    orderNumber: "CP-261201-0001",
    orderStatus: "CONFIRMED",
    paymentStatus,
    paymentGateway: "STRIPE",
    currency: "BDT",
    subtotal: 1800,
    shipping: 170,
    discount: 0,
    total: 1970,
    shippingAddress: {
      fullName: "Nadia Rahman",
      phone: "+8801711000000",
      streetAddress: "12 Rose Lane",
      city: "Dhaka",
      stateDivision: "Dhaka",
      postalCode: "1205",
      countryCode: "BD",
      countryName: "Bangladesh",
    },
    notes: null,
    digitalOnly: false,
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
    lastPaymentFailure: null,
    cancelReason: null,
    refundStatus: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    paidAt,
    cancelledAt: null,
    estimatedDeliveryMin: "2026-12-06",
    estimatedDeliveryMax: "2026-12-08",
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

  it("redirects empty and unavailable carts to /cart, shows unavailable 409 branch, navigates on PAYMENT_IN_PROGRESS, and validates short phone on blur (AC-2, AC-4, AC-9, AC-10, AC-16, AC-18)", async () => {
    const user = userEvent.setup();

    // Empty cart redirects to /cart
    const emptyView = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({
            quote: {
              lines: [],
              subtotal: 0,
              total: 170,
              blockers: ["CART_EMPTY"],
            },
          })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );
    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith("/cart");
    });
    emptyView.unmount();
    mockReplace.mockReset();

    // Unavailable 409 shows /cart link and disables Pay without auto-redirecting
    const unavailableQuote = makePayload({
      quote: {
        lines: [],
        subtotal: 0,
        total: 170,
        blockers: ["CART_HAS_UNAVAILABLE_ITEMS"],
      },
    }).quote;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                message: "Items unavailable",
                statusCode: 409,
                code: "CHECKOUT_CHANGED",
                details: { quote: unavailableQuote },
              },
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                message: "Payment already processing",
                statusCode: 409,
                code: "PAYMENT_IN_PROGRESS",
                details: { orderNumber: "CP-261201-0099" },
              },
            },
            409,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: {
                message: "Too many attempts",
                statusCode: 429,
              },
            },
            429,
            { "retry-after": "30" },
          ),
        ),
    );

    const completeAddress = {
      fullName: "Nadia Rahman",
      phone: "+8801711000000",
      streetAddress: "House 12, Road 4",
      city: "Dhaka",
      countryCode: "BD",
    };

    const unavView = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({ prefillAddress: completeAddress })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    // Phone < 7 digits rejected inline on blur with programmatic aria-invalid
    const phoneInput = screen.getByLabelText(/Phone/);
    await user.clear(phoneInput);
    await user.type(phoneInput, "123-45--");
    await user.tab();
    expect(phoneInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/at least 7 digits/i)).toBeInTheDocument();

    // Restore valid phone and trigger 409 unavailable
    await user.clear(phoneInput);
    await user.type(phoneInput, "+8801711000000");
    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Some items in your cart are no longer available.",
    );
    expect(
      screen.getByRole("link", { name: /Return to cart/i }),
    ).toHaveAttribute("href", "/cart");
    expect(screen.getByRole("button", { name: /Pay/ })).toBeDisabled();
    expect(mockReplace).not.toHaveBeenCalled();
    unavView.unmount();

    // 409 PAYMENT_IN_PROGRESS pushes to /checkout/complete?order=...
    const inProgressView = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload({ prefillAddress: completeAddress })}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );
    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(
        "/checkout/complete?order=CP-261201-0099",
      );
    });

    // 429 Retry-After displays wait seconds inline
    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));
    expect(await screen.findByText(/30 seconds/)).toBeInTheDocument();
    inProgressView.unmount();
  });

  it("renders CheckoutSkeleton with an aria-busy loading surface (AC-2)", () => {
    const { container } = render(<CheckoutSkeleton />);
    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
  });

  it("keeps a retryable error instead of redirecting to /cart when post merge requote fails on an initially empty quote (AC-2)", async () => {
    const user = userEvent.setup();
    const productId = "0194f3e0-1111-7abc-8def-012345678901";
    const variantId = "0194f3e0-2222-7abc-8def-012345678902";
    const customer: AuthUser = {
      id: "0194f3e0-3333-7abc-8def-012345678903",
      name: "Nadia Rahman",
      email: "nadia@example.com",
      role: "CUSTOMER",
      avatarUrl: null,
      emailVerified: true,
    };

    useGuestCartStore.getState().clearGuestCart();
    useGuestCartStore.getState().addOrIncrementLine(productId, variantId);

    const mergedPayload = makePayload();
    let checkoutQuoteAttempts = 0;

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/api/auth/me")) {
        return Promise.resolve(jsonResponse(customer));
      }
      if (url.includes("/api/cart/merge")) {
        return Promise.resolve(
          jsonResponse({
            data: {
              lines: mergedPayload.quote.lines.map(
                ({ lineTotal: _lineTotal, ...cartLine }) => cartLine,
              ),
              adjustments: [],
            },
          }),
        );
      }
      if (url.includes("/api/checkout")) {
        checkoutQuoteAttempts += 1;
        if (checkoutQuoteAttempts === 1) {
          return Promise.resolve(
            jsonResponse(
              {
                error: {
                  message: "Temporary checkout quote outage",
                  statusCode: 503,
                },
              },
              503,
            ),
          );
        }
        return Promise.resolve(jsonResponse({ data: mergedPayload }));
      }
      return Promise.resolve(jsonResponse({ data: { lines: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      render(
        <SessionProvider>
          <CartProvider>
            <CurrencyProvider currency="BDT">
              <CheckoutClient
                initialPayload={makePayload({
                  quote: {
                    lines: [],
                    subtotal: 0,
                    total: 170,
                    blockers: ["CART_EMPTY"],
                  },
                })}
                effectivePaymentMode="fake"
                stripePublishableKey={null}
              />
            </CurrencyProvider>
          </CartProvider>
        </SessionProvider>,
      );

      // Must show a visible retryable error alert and MUST NOT redirect to /cart
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /Temporary checkout quote outage|Could not refresh/i,
      );
      expect(mockReplace).not.toHaveBeenCalled();

      // Clicking Try again retries the checkout requote and recovers the merged cart
      const retryButton = screen.getByRole("button", { name: /Try again/i });
      await user.click(retryButton);

      expect(
        await screen.findByText("Sunflower Amigurumi Bear"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Pay ৳1,970/ }),
      ).toBeInTheDocument();
      expect(mockReplace).not.toHaveBeenCalled();
    } finally {
      useGuestCartStore.getState().clearGuestCart();
    }
  });

  it("keeps a retryable error instead of redirecting to /cart when the sign in cart merge fails on an initially empty quote (AC-2, AC-11)", async () => {
    const user = userEvent.setup();
    const productId = "0194f3e0-1111-7abc-8def-012345678901";
    const variantId = "0194f3e0-2222-7abc-8def-012345678902";
    const customer: AuthUser = {
      id: "0194f3e0-3333-7abc-8def-012345678903",
      name: "Nadia Rahman",
      email: "nadia@example.com",
      role: "CUSTOMER",
      avatarUrl: null,
      emailVerified: true,
    };

    useGuestCartStore.getState().clearGuestCart();
    useGuestCartStore.getState().addOrIncrementLine(productId, variantId);

    const mergedPayload = makePayload();
    let mergeAttempts = 0;

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/api/auth/me")) {
        return Promise.resolve(jsonResponse(customer));
      }
      if (url.includes("/api/cart/merge")) {
        mergeAttempts += 1;
        if (mergeAttempts === 1) {
          return Promise.resolve(
            jsonResponse(
              {
                error: {
                  message: "Temporary cart outage",
                  statusCode: 503,
                },
              },
              503,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse({
            data: {
              lines: mergedPayload.quote.lines.map(
                ({ lineTotal: _lineTotal, ...cartLine }) => cartLine,
              ),
              adjustments: [],
            },
          }),
        );
      }
      if (url.includes("/api/checkout")) {
        return Promise.resolve(jsonResponse({ data: mergedPayload }));
      }
      return Promise.resolve(jsonResponse({ data: { lines: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      render(
        <SessionProvider>
          <CartProvider>
            <CurrencyProvider currency="BDT">
              <CheckoutClient
                initialPayload={makePayload({
                  quote: {
                    lines: [],
                    subtotal: 0,
                    total: 170,
                    blockers: ["CART_EMPTY"],
                  },
                })}
                effectivePaymentMode="fake"
                stripePublishableKey={null}
              />
            </CurrencyProvider>
          </CartProvider>
        </SessionProvider>,
      );

      // A failed merge must show a retryable error and MUST NOT redirect to /cart
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /Could not merge your saved cart/i,
      );
      expect(mockReplace).not.toHaveBeenCalled();

      // Try again retries the merge, requotes, and renders the merged cart
      await user.click(screen.getByRole("button", { name: /Try again/i }));

      expect(
        await screen.findByText("Sunflower Amigurumi Bear"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Pay ৳1,970/ }),
      ).toBeInTheDocument();
      expect(mockReplace).not.toHaveBeenCalled();
    } finally {
      useGuestCartStore.getState().clearGuestCart();
    }
  });

  it("requotes and surfaces the drift alert when 409 CHECKOUT_CHANGED omits details.quote", async () => {
    const user = userEvent.setup();
    const baseLine = makePayload().quote.lines[0];
    if (!baseLine) {
      throw new Error("Expected default checkout line");
    }
    const updatedPayload = makePayload({
      quote: {
        lines: [{ ...baseLine, unitPriceBdt: 2100, lineTotal: 2100 }],
        subtotal: 2100,
        total: 2270,
      },
    });

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/api/checkout/orders") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                message:
                  "Your order changed. Review the new total and press Pay again.",
                statusCode: 409,
                code: "CHECKOUT_CHANGED",
              },
            },
            409,
          ),
        );
      }
      if (url.includes("/api/checkout")) {
        return Promise.resolve(jsonResponse({ data: updatedPayload }));
      }
      return Promise.resolve(jsonResponse({ data: { lines: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={makePayload()}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    await user.type(screen.getByLabelText(/Street address/i), "12 Rose Lane");
    await user.type(screen.getByLabelText(/City/i), "Dhaka");

    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your order changed. Review the new total and press Pay again.",
    );
    expect(
      await screen.findByRole("button", { name: /Pay ৳2,270/ }),
    ).toBeInTheDocument();
  });

  it("keeps Pay disabled and blocks order creation while a visitor cart merge is still running on a non empty initial quote (AC-2)", async () => {
    const user = userEvent.setup();
    const productId = "0194f3e0-1111-7abc-8def-012345678911";
    const variantId = "0194f3e0-2222-7abc-8def-012345678922";
    const customer: AuthUser = {
      id: "0194f3e0-3333-7abc-8def-012345678933",
      name: "Nadia Rahman",
      email: "nadia@example.com",
      role: "CUSTOMER",
      avatarUrl: null,
      emailVerified: true,
    };

    const completeAddress = {
      fullName: "Nadia Rahman",
      phone: "+8801711000000",
      streetAddress: "House 12, Road 4",
      city: "Dhaka",
      countryCode: "BD",
    };

    const initialPayload = makePayload({ prefillAddress: completeAddress });
    const baseLine = initialPayload.quote.lines[0];
    if (!baseLine) {
      throw new Error("Expected base checkout line");
    }
    const mergedPayload = makePayload({
      prefillAddress: completeAddress,
      quote: {
        lines: [
          baseLine,
          {
            ...baseLine,
            productId,
            variantId,
            slug: "rose-keychain",
            title: "Rose Crochet Keychain",
            variantLabel: "Crimson",
            unitPriceBdt: 900,
            unitPriceUsd: 11,
            quantity: 1,
            lineTotal: 900,
          },
        ],
        subtotal: 2700,
        shipping: { zoneName: "Domestic BD", amount: 170 },
        total: 2870,
      },
    });

    useGuestCartStore.getState().clearGuestCart();
    useGuestCartStore.getState().addOrIncrementLine(productId, variantId);

    let resolveMerge: ((response: Response) => void) | null = null;
    const mergePromise = new Promise<Response>((resolve) => {
      resolveMerge = resolve;
    });
    let resolveRequote: ((response: Response) => void) | null = null;
    const requotePromise = new Promise<Response>((resolve) => {
      resolveRequote = resolve;
    });
    const orderCreateRequests: Array<{ expectedTotal?: number }> = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/api/auth/me")) {
        return Promise.resolve(jsonResponse(customer));
      }
      if (url.includes("/api/cart/merge")) {
        return mergePromise;
      }
      if (url.includes("/api/checkout/orders") && init?.method === "POST") {
        const parsed =
          typeof init.body === "string"
            ? (JSON.parse(init.body) as { expectedTotal?: number })
            : {};
        orderCreateRequests.push(parsed);
        return Promise.resolve(
          jsonResponse({
            data: {
              orderNumber: "CP-261208-0001",
              clientSecret: "fake_secret_merged",
              currency: "BDT",
              subtotal: 2700,
              shipping: 170,
              total: 2870,
              expiresAt: "2026-12-08T15:00:00.000Z",
            },
          }),
        );
      }
      if (url.includes("/api/checkout/test-events")) {
        return Promise.resolve(jsonResponse({ received: true }));
      }
      if (url.includes("/api/checkout")) {
        return requotePromise;
      }
      return Promise.resolve(jsonResponse({ data: { lines: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { container } = render(
        <SessionProvider>
          <CartProvider>
            <CurrencyProvider currency="BDT">
              <CheckoutClient
                initialPayload={initialPayload}
                effectivePaymentMode="fake"
                stripePublishableKey={null}
              />
            </CurrencyProvider>
          </CartProvider>
        </SessionProvider>,
      );

      // Phase 1: visitor cart merge is still in flight (!cartReady) -> Pay disabled, no order request
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining("/api/cart/merge"),
          expect.any(Object),
        );
      });

      const earlyPayButton = screen.getByRole("button", {
        name: /Pay ৳1,970/,
      });
      expect(earlyPayButton).toBeDisabled();
      await user.click(earlyPayButton);
      expect(orderCreateRequests).toHaveLength(0);

      // Phase 2: merge resolves, post merge requote starts (needsMergeRequote) -> skeleton shown, still no order request
      const finishMerge = resolveMerge as ((response: Response) => void) | null;
      if (!finishMerge) {
        throw new Error("Expected merge resolver");
      }
      await act(async () => {
        finishMerge(
          jsonResponse({
            data: {
              lines: mergedPayload.quote.lines.map(
                ({ lineTotal: _lineTotal, ...cartLine }) => cartLine,
              ),
              adjustments: [],
            },
          }),
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining("/api/checkout?"),
          expect.any(Object),
        );
      });
      expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
      expect(orderCreateRequests).toHaveLength(0);

      // Phase 3: post merge requote resolves -> merged total rendered and Pay enables
      const finishRequote = resolveRequote as
        ((response: Response) => void) | null;
      if (!finishRequote) {
        throw new Error("Expected requote resolver");
      }
      await act(async () => {
        finishRequote(jsonResponse({ data: mergedPayload }));
        await Promise.resolve();
      });

      const mergedPayButton = await screen.findByRole("button", {
        name: /Pay ৳2,870/,
      });
      await waitFor(() => {
        expect(mergedPayButton).toBeEnabled();
      });
      expect(orderCreateRequests).toHaveLength(0);

      await user.click(mergedPayButton);
      await waitFor(() => {
        expect(orderCreateRequests).toEqual([
          expect.objectContaining({ expectedTotal: 2870 }),
        ]);
      });

      const quoteCalls = fetchMock.mock.calls.filter(([input]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return url.includes("/api/checkout?");
      });
      expect(quoteCalls).toHaveLength(1);
    } finally {
      useGuestCartStore.getState().clearGuestCart();
    }
  });

  it("freezes the shipping address and order notes while the payment is submitting", async () => {
    const user = userEvent.setup();
    const completeAddress = {
      fullName: "Nadia Rahman",
      phone: "+8801711000000",
      streetAddress: "House 12, Road 4",
      city: "Dhaka",
      countryCode: "BD",
    };
    const initialPayload = makePayload({ prefillAddress: completeAddress });

    let resolveOrder: ((response: Response) => void) | null = null;
    const orderPromise = new Promise<Response>((resolve) => {
      resolveOrder = resolve;
    });
    const orderBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/api/checkout/orders") && init?.method === "POST") {
        orderBodies.push(
          typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {},
        );
        return orderPromise;
      }
      if (url.includes("/api/checkout/test-events")) {
        return Promise.resolve(jsonResponse({ received: true }));
      }
      return Promise.resolve(jsonResponse({ data: { lines: [] } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={initialPayload}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    const streetInput = screen.getByLabelText(/Street address/);
    await user.type(streetInput, " extra");

    await user.click(screen.getByRole("button", { name: /Pay ৳1,970/ }));
    await waitFor(() => {
      expect(orderBodies).toHaveLength(1);
    });

    const frozenStreet = screen.getByLabelText(/Street address/);
    expect(frozenStreet).toBeDisabled();
    expect(frozenStreet).toHaveValue("House 12, Road 4 extra");
    expect(screen.getByLabelText(/Full name/)).toBeDisabled();
    expect(screen.getByLabelText(/Phone/)).toBeDisabled();
    expect(screen.getByLabelText(/Country/)).toBeDisabled();
    expect(screen.getByRole("textbox", { name: /Order notes/ })).toBeDisabled();

    fireEvent.change(frozenStreet, {
      target: { value: "Changed during payment" },
    });
    expect(frozenStreet).toHaveValue("House 12, Road 4 extra");

    const finishOrder = resolveOrder as ((response: Response) => void) | null;
    if (!finishOrder) {
      throw new Error("Expected order resolver");
    }
    await act(async () => {
      finishOrder(
        jsonResponse({
          data: {
            orderNumber: "CP-261212-0001",
            clientSecret: "fake_secret_frozen",
            currency: "BDT",
            subtotal: 1800,
            shipping: 170,
            total: 1970,
            expiresAt: "2026-12-12T15:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(
        "/checkout/complete?order=CP-261212-0001",
      );
    });
  });

  it("disables Pay and blocks order creation when currency or country requote fails until a fresh quote succeeds (AC-5, AC-6)", async () => {
    const user = userEvent.setup();
    const completeAddress = {
      fullName: "Nadia Rahman",
      phone: "+8801711000000",
      streetAddress: "House 12, Road 4",
      city: "Dhaka",
      countryCode: "BD",
    };

    const initialPayload = makePayload({ prefillAddress: completeAddress });
    const baseLine = initialPayload.quote.lines[0];
    if (!baseLine) {
      throw new Error("Expected base checkout line");
    }

    const usdPayload = makePayload({
      prefillAddress: completeAddress,
      quote: {
        currency: "USD",
        countryCode: "BD",
        lines: [{ ...baseLine, lineTotal: 22 }],
        subtotal: 22,
        shipping: { zoneName: "Domestic BD", amount: 2 },
        total: 24,
      },
    });
    const caUsdPayload = makePayload({
      prefillAddress: completeAddress,
      quote: {
        currency: "USD",
        countryCode: "CA",
        lines: [{ ...baseLine, lineTotal: 22 }],
        subtotal: 22,
        shipping: { zoneName: "International", amount: 20 },
        total: 42,
      },
    });

    let usdQuoteAttempts = 0;
    let caQuoteAttempts = 0;
    const orderCreateRequests: Array<{
      currency?: string;
      expectedTotal?: number;
    }> = [];

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes("/api/checkout/orders") && init?.method === "POST") {
        const parsed =
          typeof init.body === "string"
            ? (JSON.parse(init.body) as {
                currency?: string;
                expectedTotal?: number;
              })
            : {};
        orderCreateRequests.push(parsed);
        return Promise.resolve(
          jsonResponse({
            data: {
              orderNumber: "CP-261210-0001",
              clientSecret: "fake_secret_usd",
              currency: parsed.currency ?? "USD",
              subtotal: 22,
              shipping: 20,
              total: 42,
              expiresAt: "2026-12-10T16:00:00.000Z",
            },
          }),
        );
      }
      if (url.includes("/api/checkout/test-events")) {
        return Promise.resolve(jsonResponse({ received: true }));
      }
      if (url.includes("/api/checkout?")) {
        const parsedUrl = new URL(url, "http://localhost");
        const currency = parsedUrl.searchParams.get("currency");
        const country = parsedUrl.searchParams.get("country");
        if (currency === "USD" && country === "BD") {
          usdQuoteAttempts += 1;
          if (usdQuoteAttempts === 1) {
            return Promise.resolve(
              jsonResponse(
                {
                  error: {
                    message: "Temporary currency requote outage",
                    statusCode: 503,
                  },
                },
                503,
              ),
            );
          }
          return Promise.resolve(jsonResponse({ data: usdPayload }));
        }
        if (currency === "USD" && country === "CA") {
          caQuoteAttempts += 1;
          if (caQuoteAttempts === 1) {
            return Promise.resolve(
              jsonResponse(
                {
                  error: {
                    message: "Temporary country requote outage",
                    statusCode: 503,
                  },
                },
                503,
              ),
            );
          }
          return Promise.resolve(jsonResponse({ data: caUsdPayload }));
        }
      }
      return Promise.resolve(jsonResponse({ data: initialPayload }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={initialPayload}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    expect(screen.getByRole("button", { name: /Pay ৳1,970/ })).toBeEnabled();

    // Switch active currency from BDT to USD; first requote fails -> Pay must stay disabled
    view.rerender(
      <CurrencyProvider currency="USD">
        <CheckoutClient
          initialPayload={initialPayload}
          effectivePaymentMode="fake"
          stripePublishableKey={null}
        />
      </CurrencyProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Temporary currency requote outage/,
    );
    const staleCurrencyPayButton = screen.getByRole("button", {
      name: /Pay ৳1,970/,
    });
    expect(staleCurrencyPayButton).toBeDisabled();
    await user.click(staleCurrencyPayButton);
    expect(orderCreateRequests).toHaveLength(0);

    // Retry succeeds -> USD quote loads and Pay enables
    await user.click(screen.getByRole("button", { name: /Try again/i }));
    const usdPayButton = await screen.findByRole("button", {
      name: /Pay \$24\.00/,
    });
    await waitFor(() => {
      expect(usdPayButton).toBeEnabled();
    });

    // Change country to CA; first requote fails -> Pay must stay disabled with stale BD quote
    await user.selectOptions(screen.getByLabelText(/Country/), "CA");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Temporary country requote outage/,
    );
    const staleCountryPayButton = screen.getByRole("button", {
      name: /Pay \$24\.00/,
    });
    expect(staleCountryPayButton).toBeDisabled();
    await user.click(staleCountryPayButton);
    expect(orderCreateRequests).toHaveLength(0);

    // Retry succeeds -> CA USD quote loads and Pay submits the fresh USD total
    await user.click(screen.getByRole("button", { name: /Try again/i }));
    const caUsdPayButton = await screen.findByRole("button", {
      name: /Pay \$42\.00/,
    });
    await waitFor(() => {
      expect(caUsdPayButton).toBeEnabled();
    });

    await user.click(caUsdPayButton);
    await waitFor(() => {
      expect(orderCreateRequests).toEqual([
        expect.objectContaining({ currency: "USD", expectedTotal: 42 }),
      ]);
    });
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
              unitPrice: "22.00",
              totalPrice: "22.00",
              isDigital: false,
              imageUrl: null,
              productSlug: "sunflower-amigurumi-bear",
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
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          cancelReason: "REPLACED",
          refundStatus: "PENDING",
        }),
        expectedText:
          "We're processing your refund because your order could not be confirmed. This page will update shortly.",
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          cancelReason: "EXPIRED",
          refundStatus: "FAILED",
        }),
        expectedText:
          "We could not complete your automatic refund. Please contact support with your order number.",
      },
      {
        order: makeOrderStatus({
          orderStatus: "CANCELLED",
          paymentStatus: "FAILED",
          cancelReason: "PAYMENT_MISMATCH",
        }),
        expectedText:
          "Your payment could not be verified automatically. Please contact support with your order number.",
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

  it("polls pending orders every 2s for 30s then every 10s, stops on CONFIRMED, and times out after 10 minutes with fallback failure copy (AC-15)", async () => {
    vi.useFakeTimers();
    try {
      // Fallback failure copy when failure message is blank
      const blankFailureView = render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
            lastPaymentFailure: { code: "card_declined", message: "" },
          })}
        />,
      );
      expect(screen.getByRole("status")).toHaveTextContent(
        "Your payment didn't go through: Your card could not be charged",
      );
      blankFailureView.unmount();

      // Pending order transitions to CONFIRMED on poll and stops polling
      const fetchPollMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "PENDING_PAYMENT",
              paymentStatus: "UNPAID",
            }),
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "CONFIRMED",
              paymentStatus: "PAID",
            }),
          }),
        );
      vi.stubGlobal("fetch", fetchPollMock);

      const confirmView = render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
          })}
        />,
      );
      expect(screen.getByRole("status")).toHaveTextContent(
        "We're still confirming your payment. This page will update, or check back in a minute.",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchPollMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchPollMock).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("heading", { name: "Payment received" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Payment received for order CP-261201-0001.",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchPollMock).toHaveBeenCalledTimes(2);
      confirmView.unmount();

      // Pending order times out after 10 minutes and announces timeout copy
      const alwaysPendingMock = vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "PENDING_PAYMENT",
              paymentStatus: "UNPAID",
            }),
          }),
        ),
      );
      vi.stubGlobal("fetch", alwaysPendingMock);

      const timeoutView = render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
          })}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 10_000);
      });
      expect(screen.getByRole("status")).toHaveTextContent(
        "Still waiting on payment confirmation. Check back shortly or contact support with your order number.",
      );
      const callsAtTimeout = alwaysPendingMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(alwaysPendingMock.mock.calls.length).toBe(callsAtTimeout);
      timeoutView.unmount();

      // Pending refund keeps polling until Stripe confirms REFUNDED, then stops
      const refundPollMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "CANCELLED",
              paymentStatus: "UNPAID",
              cancelReason: "REPLACED",
              refundStatus: "PENDING",
            }),
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "CANCELLED",
              paymentStatus: "REFUNDED",
              cancelReason: "REPLACED",
              refundStatus: "SUCCEEDED",
            }),
          }),
        );
      vi.stubGlobal("fetch", refundPollMock);

      const refundView = render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            orderStatus: "CANCELLED",
            paymentStatus: "UNPAID",
            cancelReason: "REPLACED",
            refundStatus: "PENDING",
          })}
        />,
      );
      expect(
        screen.getByRole("heading", { name: "Processing refund" }),
      ).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(refundPollMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(refundPollMock).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("status")).toHaveTextContent(
        "Your payment was refunded because an item sold out while you were paying.",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(refundPollMock).toHaveBeenCalledTimes(2);
      refundView.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for CartProvider account readiness before broadcasting cart sync on a full page confirmed return (AC-15)", async () => {
    const postedMessages: Array<{ channel: string; payload: unknown }> = [];

    class MockBroadcastChannel {
      readonly name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
      }
      postMessage(payload: unknown): void {
        postedMessages.push({ channel: this.name, payload });
      }
      close(): void {
        // noop
      }
    }

    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);

    const customer: AuthUser = {
      id: "0194f3e0-9999-7abc-8def-012345678999",
      name: "Nadia Rahman",
      email: "nadia@example.com",
      role: "CUSTOMER",
      avatarUrl: null,
      emailVerified: true,
    };

    let resolveSession!: (response: Response) => void;
    const sessionPromise = new Promise<Response>((resolve) => {
      resolveSession = resolve;
    });

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/api/auth/me")) {
        return sessionPromise;
      }
      if (url.includes("/api/cart")) {
        return Promise.resolve(jsonResponse({ data: { lines: [] } }));
      }
      return Promise.resolve(jsonResponse({ data: {} }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <SessionProvider>
        <CartProvider>
          <OrderCompleteClient
            initialOrder={makeOrderStatus({
              orderStatus: "CONFIRMED",
              paymentStatus: "PAID",
            })}
          />
        </CartProvider>
      </SessionProvider>,
    );

    // While session is still loading, CartProvider is in visitor mode -> no cp_cart broadcast yet
    expect(postedMessages).toHaveLength(0);

    // Resolve the delayed session so CartProvider transitions into account mode
    await act(async () => {
      resolveSession(jsonResponse(customer));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(postedMessages).toHaveLength(1);
      expect(postedMessages[0]).toMatchObject({
        channel: "cp_cart",
        payload: {
          type: "sync",
          userId: customer.id,
        },
      });
    });
  });

  it("shows a subtle refresh warning when a status poll fails and clears it when polling recovers", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new Error("network offline"))
        .mockResolvedValueOnce(
          jsonResponse({
            data: makeOrderStatus({
              orderStatus: "PENDING_PAYMENT",
              paymentStatus: "UNPAID",
            }),
          }),
        );
      vi.stubGlobal("fetch", fetchMock);

      render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            orderStatus: "PENDING_PAYMENT",
            paymentStatus: "UNPAID",
          })}
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(
          "Having trouble refreshing your order status. Still checking...",
        ),
      ).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        screen.queryByText(
          "Having trouble refreshing your order status. Still checking...",
        ),
      ).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the full confirmation receipt with copy, payment, delivery, address, notes, items, totals, and tracking link (AC-1, AC-10)", async () => {
    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      render(
        <OrderCompleteClient
          initialOrder={makeOrderStatus({
            subtotal: 1800,
            shipping: 170,
            discount: 25,
            total: 1945,
            notes: "Please gift wrap",
            estimatedDeliveryMin: "2026-12-06",
            estimatedDeliveryMax: "2026-12-08",
            items: [
              {
                productTitle: "Sunflower Amigurumi Bear",
                variantDescription: "Golden Yellow",
                quantity: 2,
                unitPrice: "900.00",
                totalPrice: "1800.00",
                isDigital: false,
                imageUrl: "https://cdn.example/bear.jpg",
                productSlug: "sunflower-amigurumi-bear",
              },
            ],
          })}
        />,
      );

      expect(
        screen.getByRole("heading", { name: "Payment received" }),
      ).toBeInTheDocument();
      expect(screen.getByText("Payment summary")).toBeInTheDocument();
      expect(screen.getByText("Card (Stripe)")).toBeInTheDocument();
      expect(screen.getByText("Payment status")).toBeInTheDocument();
      expect(screen.getAllByText("Paid").length).toBeGreaterThan(0);
      expect(
        document.querySelector('time[dateTime="2026-12-01T10:05:00.000Z"]'),
      ).toBeInTheDocument();
      expect(screen.getByText("Shipping address")).toBeInTheDocument();
      expect(screen.getByText("Nadia Rahman")).toBeInTheDocument();
      expect(screen.getByText("12 Rose Lane")).toBeInTheDocument();
      expect(screen.getByText("Dhaka, Dhaka, 1205")).toBeInTheDocument();
      expect(screen.getByText("Bangladesh")).toBeInTheDocument();
      expect(screen.getByText("+8801711000000")).toBeInTheDocument();
      expect(screen.getByText("Order notes")).toBeInTheDocument();
      expect(screen.getByText("Please gift wrap")).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: "Sunflower Amigurumi Bear" }),
      ).toHaveAttribute("href", "/shop/sunflower-amigurumi-bear");
      expect(screen.getByText("Golden Yellow")).toBeInTheDocument();
      expect(screen.getByText(/Qty 2 at ৳900 each/)).toBeInTheDocument();
      expect(screen.getByText("Subtotal")).toBeInTheDocument();
      expect(screen.getAllByText("৳1,800").length).toBeGreaterThan(0);
      expect(screen.getByText("Shipping")).toBeInTheDocument();
      expect(screen.getByText("৳170")).toBeInTheDocument();
      expect(screen.getByText("Discount")).toBeInTheDocument();
      expect(screen.getByText("−৳25")).toBeInTheDocument();
      expect(screen.getByText("Total")).toBeInTheDocument();
      expect(screen.getByText("৳1,945")).toBeInTheDocument();
      expect(screen.getByText("Estimated delivery")).toBeInTheDocument();
      expect(
        document.querySelector('time[dateTime="2026-12-06"]'),
      ).toHaveTextContent("Dec 6, 2026");
      expect(
        document.querySelector('time[dateTime="2026-12-08"]'),
      ).toHaveTextContent("Dec 8, 2026");
      expect(
        screen.getByRole("link", { name: /Track your order/ }),
      ).toHaveAttribute("href", "/orders/CP-261201-0001");

      fireEvent.click(
        screen.getByRole("button", { name: "Copy Order number" }),
      );
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("CP-261201-0001");
      });
      expect(
        await screen.findByText("Order number copied."),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Copied Order number" }),
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it("hides zero discount, shipping address for digital only orders, and paid time when unpaid (AC-1)", () => {
    render(
      <OrderCompleteClient
        initialOrder={makeOrderStatus({
          orderStatus: "PENDING_PAYMENT",
          paymentStatus: "UNPAID",
          discount: 0,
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
    expect(screen.getByText("Crochet Pattern PDF")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Crochet Pattern PDF" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Discount")).not.toBeInTheDocument();
    expect(screen.queryByText("Shipping address")).not.toBeInTheDocument();
    expect(screen.queryByText("Estimated delivery")).not.toBeInTheDocument();
    expect(screen.queryByText("Order notes")).not.toBeInTheDocument();
    expect(screen.queryByText("Paid")).not.toBeInTheDocument();
  });

  it.each([
    [
      "PROCESSING",
      "Processing your order",
      "We are getting your order ready.",
      "Order CP-261201-0001 is being processed.",
    ],
    [
      "HANDCRAFTING",
      "Handcrafting your order",
      "Your pieces are being made by hand.",
      "Order CP-261201-0001 is being handcrafted.",
    ],
    [
      "READY_TO_SHIP",
      "Ready to ship",
      "Your order is packed and ready for the courier.",
      "Order CP-261201-0001 is ready to ship.",
    ],
    [
      "SHIPPED",
      "Order shipped",
      "Your order is on the way.",
      "Order CP-261201-0001 has shipped.",
    ],
    [
      "DELIVERED",
      "Order delivered",
      "Your order has arrived.",
      "Order CP-261201-0001 has been delivered.",
    ],
    [
      "REFUNDED",
      "Order refunded",
      "Your payment has been refunded.",
      "Your payment for order CP-261201-0001 has been refunded.",
    ],
  ] as const)(
    "stops polling immediately when revisiting a %s order and links to tracking (AC-2, AC-7)",
    async (orderStatus, heading, description, announcement) => {
      vi.useFakeTimers();
      try {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        render(
          <OrderCompleteClient
            initialOrder={makeOrderStatus({
              orderStatus,
              paymentStatus: orderStatus === "REFUNDED" ? "REFUNDED" : "PAID",
              refundStatus: orderStatus === "REFUNDED" ? "SUCCEEDED" : null,
            })}
          />,
        );

        expect(
          screen.getByRole("heading", { name: heading }),
        ).toBeInTheDocument();
        expect(screen.getAllByText(description).length).toBeGreaterThan(0);
        expect(screen.getByRole("status")).toHaveTextContent(announcement);
        expect(
          screen.getByRole("link", { name: /Track your order/ }),
        ).toHaveAttribute("href", "/orders/CP-261201-0001");
        if (orderStatus === "REFUNDED") {
          expect(
            screen.queryByText("Estimated delivery"),
          ).not.toBeInTheDocument();
        } else {
          expect(screen.getByText("Estimated delivery")).toBeInTheDocument();
        }

        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
