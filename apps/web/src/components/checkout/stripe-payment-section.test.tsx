import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  CheckoutOrderCreateResponseDto,
  CheckoutPayloadDto,
} from "@crochet-peakz/shared";
import { CurrencyProvider } from "../currency/currency-provider";
import { CheckoutClient } from "./checkout-client";
import { StripePaymentSection } from "./stripe-payment-section";

const {
  mockThemeState,
  mockLoadStripe,
  mockElementsUpdate,
  mockElementsSubmit,
  mockConfirmPayment,
  mockElementsMountCount,
  lastElementsOptions,
  mockAsyncElementsResolution,
} = vi.hoisted(() => ({
  mockThemeState: { resolvedTheme: "light" },
  mockLoadStripe: vi.fn<() => Promise<Record<string, unknown> | null>>(() =>
    Promise.resolve({}),
  ),
  mockElementsUpdate: vi.fn<
    (options: Record<string, unknown>) => Promise<void>
  >(() => Promise.resolve()),
  mockElementsSubmit: vi.fn(),
  mockConfirmPayment: vi.fn(),
  mockElementsMountCount: { count: 0 },
  lastElementsOptions: { value: null as Record<string, unknown> | null },
  mockAsyncElementsResolution: { enabled: false },
}));

const MockStripeReadyContext = createContext(true);

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: mockThemeState.resolvedTheme }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("../../lib/currency/actions", () => ({
  setCurrency: vi.fn(() => Promise.resolve({ ok: true as const })),
}));

vi.mock("@stripe/stripe-js/pure", () => ({
  loadStripe: mockLoadStripe,
}));

const mockStripeInstance = { confirmPayment: mockConfirmPayment };
const mockElementsInstance = {
  update: mockElementsUpdate,
  submit: mockElementsSubmit,
};

vi.mock("@stripe/react-stripe-js", () => ({
  Elements: ({
    stripe,
    options,
    children,
  }: {
    stripe: unknown;
    options: Record<string, unknown>;
    children: ReactNode;
  }) => {
    lastElementsOptions.value = options;
    const [ready, setReady] = useState(!mockAsyncElementsResolution.enabled);

    useEffect(() => {
      mockElementsMountCount.count += 1;
    }, []);

    useEffect(() => {
      if (!mockAsyncElementsResolution.enabled) {
        return;
      }
      let cancelled = false;
      Promise.resolve(stripe).then(
        (instance) => {
          if (!cancelled) {
            setReady(instance !== null && instance !== undefined);
          }
        },
        () => {
          if (!cancelled) {
            setReady(false);
          }
        },
      );
      return () => {
        cancelled = true;
      };
    }, [stripe]);

    return (
      <MockStripeReadyContext.Provider value={ready}>
        <div data-testid="mock-stripe-elements">{children}</div>
      </MockStripeReadyContext.Provider>
    );
  },
  PaymentElement: () => <div data-testid="mock-payment-element" />,
  useStripe: () => {
    const ready = useContext(MockStripeReadyContext);
    return ready ? mockStripeInstance : null;
  },
  useElements: () => {
    const ready = useContext(MockStripeReadyContext);
    return ready ? mockElementsInstance : null;
  },
}));

/** Counts the checkout quote requests the page sent to the API. */
function checkoutQuoteFetches(mock: { mock: { calls: unknown[][] } }): number {
  return mock.mock.calls.filter(([input]) => {
    const url = String(input);
    return url.includes("/api/checkout") && !url.includes("/orders");
  }).length;
}

function makeCreatedOrder(): CheckoutOrderCreateResponseDto {
  return {
    orderNumber: "CP-261206-0001",
    clientSecret: "pi_test_123_secret_abc",
    currency: "BDT",
    subtotal: 1800,
    shipping: 170,
    total: 1970,
    expiresAt: "2026-12-06T12:30:00.000Z",
  };
}

describe("StripePaymentSection component (AC-6, AC-7, AC-11, AC-18)", () => {
  beforeEach(() => {
    mockThemeState.resolvedTheme = "light";
    mockAsyncElementsResolution.enabled = false;
    mockLoadStripe.mockReset();
    mockLoadStripe.mockImplementation(() => Promise.resolve({}));
    mockElementsUpdate.mockReset();
    mockElementsUpdate.mockImplementation(() => Promise.resolve());
    mockElementsSubmit.mockReset();
    mockConfirmPayment.mockReset();
    mockElementsMountCount.count = 0;
    lastElementsOptions.value = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("seeds deferred Elements options and calls elements.update on amount, currency, payment method, and theme changes without remounting", async () => {
    const onBeforeSubmit = vi.fn(() => true);
    const onCreateOrder = vi.fn(() => Promise.resolve(makeCreatedOrder()));
    const onConfirmedWithoutRedirect = vi.fn();

    const { rerender } = render(
      <StripePaymentSection
        publishableKey="pk_test_checkout_section"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
      />,
    );

    expect(lastElementsOptions.value).toMatchObject({
      mode: "payment",
      amount: 197000,
      currency: "bdt",
      allowedPaymentMethodTypes: ["card"],
    });
    expect(mockElementsUpdate).toHaveBeenCalledTimes(1);
    expect(mockElementsUpdate.mock.calls[0]?.[0]).toMatchObject({
      amount: 197000,
      currency: "bdt",
      allowedPaymentMethodTypes: ["card"],
      appearance: { theme: "stripe" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });

    // Switching to USD and dark theme updates Elements in place without remounting
    mockThemeState.resolvedTheme = "dark";
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_checkout_section"
        amountMinor={4200}
        currency="USD"
        payLabel="Pay $42.00"
        disabled={false}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
      />,
    );

    expect(mockElementsUpdate).toHaveBeenCalledTimes(2);
    expect(mockElementsUpdate.mock.calls[1]?.[0]).toMatchObject({
      amount: 4200,
      currency: "usd",
      allowedPaymentMethodTypes: ["card", "link"],
      appearance: { theme: "night" },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Pay $42.00" })).toBeEnabled();
    });
  });

  it("does not create or confirm an order when the quote changes during Elements submit", async () => {
    const user = userEvent.setup();
    let resolveSubmit!: () => void;
    const pendingSubmit = new Promise<{ error?: { message?: string } }>(
      (resolve) => {
        resolveSubmit = () => {
          resolve({});
        };
      },
    );
    mockElementsSubmit.mockImplementation(() => pendingSubmit);

    const onBeforeSubmit = vi.fn(() => true);
    const onCreateOrder = vi.fn(() => Promise.resolve(makeCreatedOrder()));
    const onConfirmedWithoutRedirect = vi.fn();

    const { rerender } = render(
      <StripePaymentSection
        publishableKey="pk_test_checkout_section"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
      />,
    );

    const payButton = screen.getByRole("button", { name: "Pay ৳1,970.00" });
    await waitFor(() => {
      expect(payButton).toBeEnabled();
    });

    await user.click(payButton);
    await waitFor(() => {
      expect(mockElementsSubmit).toHaveBeenCalledTimes(1);
    });

    // The quote moves while Elements is still collecting payment details.
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_checkout_section"
        amountMinor={430000}
        currency="BDT"
        payLabel="Pay ৳4,300.00"
        disabled={false}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
      />,
    );

    await act(async () => {
      resolveSubmit();
      await pendingSubmit;
    });

    expect(
      await screen.findByText(/Your order total changed/),
    ).toBeInTheDocument();
    expect(onCreateOrder).not.toHaveBeenCalled();
    expect(mockConfirmPayment).not.toHaveBeenCalled();
    expect(onConfirmedWithoutRedirect).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(mockElementsUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ amount: 430000, currency: "bdt" }),
      );
    });
  });

  it("shows Stripe decline text for resolved error results and safe inline errors for rejected Stripe.js promises", async () => {
    const user = userEvent.setup();
    const onBeforeSubmit = vi.fn(() => true);
    const onCreateOrder = vi.fn(() => Promise.resolve(makeCreatedOrder()));
    const onConfirmedWithoutRedirect = vi.fn();

    render(
      <StripePaymentSection
        publishableKey="pk_test_checkout_section"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
      />,
    );

    const payButton = screen.getByRole("button", { name: "Pay ৳1,970.00" });
    await waitFor(() => {
      expect(payButton).toBeEnabled();
    });

    // 1. Resolved Stripe decline message stays verbatim
    mockElementsSubmit.mockResolvedValueOnce({});
    mockConfirmPayment.mockResolvedValueOnce({
      error: { message: "Your card has insufficient funds." },
    });

    await user.click(payButton);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your card has insufficient funds.",
    );
    expect(payButton).toBeEnabled();
    expect(onConfirmedWithoutRedirect).not.toHaveBeenCalled();

    // 2. Rejected elements.submit() shows safe inline error instead of unhandled rejection
    mockElementsSubmit.mockRejectedValueOnce(
      new Error("Stripe iframe network failure"),
    );

    await user.click(payButton);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not complete your payment|try again/i,
      );
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent(
      "Stripe iframe network failure",
    );
    expect(payButton).toBeEnabled();

    // 3. Rejected stripe.confirmPayment() shows safe inline error and re-enables button
    mockElementsSubmit.mockResolvedValueOnce({});
    mockConfirmPayment.mockRejectedValueOnce(new Error("SDK timeout"));

    await user.click(payButton);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not complete your payment|try again/i,
      );
    });
    expect(screen.getByRole("alert")).not.toHaveTextContent("SDK timeout");
    expect(payButton).toBeEnabled();
    expect(onConfirmedWithoutRedirect).not.toHaveBeenCalled();

    // 4. Successful confirmation without redirect navigates to completion
    mockElementsSubmit.mockResolvedValueOnce({});
    mockConfirmPayment.mockResolvedValueOnce({});

    await user.click(payButton);
    await waitFor(() => {
      expect(onConfirmedWithoutRedirect).toHaveBeenCalledWith("CP-261206-0001");
    });
  });

  it("drives activeCurrency through CheckoutClient to requote USD totals and update Stripe Elements options without remounting (AC-6)", async () => {
    const bdtPayload: CheckoutPayloadDto = {
      context: {
        email: "nadia@example.com",
        emailVerified: true,
        paymentMode: "stripe",
        prefillAddress: {
          fullName: "Nadia Rahman",
          phone: "+880 1711-000000",
          countryCode: "BD",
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
      },
    };

    const usdPayload: CheckoutPayloadDto = {
      ...bdtPayload,
      quote: {
        ...bdtPayload.quote,
        currency: "USD",
        countryCode: "US",
        lines: bdtPayload.quote.lines.map((line) => ({
          ...line,
          lineTotal: 22,
        })),
        subtotal: 22,
        shipping: { zoneName: "Domestic BD", amount: 2 },
        total: 24,
      },
    };

    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ data: usdPayload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={bdtPayload}
          effectivePaymentMode="stripe"
          stripePublishableKey="pk_test_checkout_section"
        />
      </CurrencyProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Pay ৳1,970" }),
    ).toBeInTheDocument();
    expect(mockElementsUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        amount: 197000,
        currency: "bdt",
        allowedPaymentMethodTypes: ["card"],
      }),
    );

    // Switch active currency from BDT to USD via CurrencyProvider without unmounting CheckoutClient
    rerender(
      <CurrencyProvider currency="USD">
        <CheckoutClient
          initialPayload={bdtPayload}
          effectivePaymentMode="stripe"
          stripePublishableKey="pk_test_checkout_section"
        />
      </CurrencyProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/checkout?currency=USD&country=BD",
        expect.any(Object),
      );
    });

    expect(
      await screen.findByRole("button", { name: "Pay $24.00" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("$22.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("$2.00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("$24.00")).toBeInTheDocument();

    expect(mockElementsUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        amount: 2400,
        currency: "usd",
        allowedPaymentMethodTypes: ["card", "link"],
      }),
    );
  });

  it("shows an inline error with a working retry when loadStripe rejects", async () => {
    const user = userEvent.setup();
    mockAsyncElementsResolution.enabled = true;
    mockLoadStripe
      .mockRejectedValueOnce(new Error("Blocked script"))
      .mockResolvedValueOnce({});

    render(
      <StripePaymentSection
        publishableKey="pk_test_rejected_load"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not load the payment form/i);
    expect(alert).not.toHaveTextContent("Blocked script");
    expect(
      screen.getByRole("button", { name: "Pay ৳1,970.00" }),
    ).toBeDisabled();

    const retryButton = screen.getByRole("button", { name: /Try again/i });
    await user.click(retryButton);

    await waitFor(() => {
      expect(mockLoadStripe).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an inline error with a working retry when loadStripe resolves to null", async () => {
    const user = userEvent.setup();
    mockAsyncElementsResolution.enabled = true;
    mockLoadStripe.mockResolvedValueOnce(null).mockResolvedValueOnce({});

    render(
      <StripePaymentSection
        publishableKey="pk_test_null_load"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not load the payment form/i,
    );
    expect(
      screen.getByRole("button", { name: "Pay ৳1,970.00" }),
    ).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /Try again/i }));

    await waitFor(() => {
      expect(mockLoadStripe).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reapplies the latest Elements state after an A to B to A reversal while that update is still in flight", async () => {
    let resolveUpdateB!: () => void;
    const pendingUpdateB = new Promise<void>((resolve) => {
      resolveUpdateB = resolve;
    });

    mockElementsUpdate.mockReset();
    mockElementsUpdate.mockReturnValueOnce(Promise.resolve());
    mockElementsUpdate
      .mockReturnValueOnce(pendingUpdateB)
      .mockReturnValue(Promise.resolve());

    const { rerender } = render(
      <StripePaymentSection
        publishableKey="pk_test_reversal"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });

    // A -> B: the B update is left in flight.
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_reversal"
        amountMinor={2400}
        currency="USD"
        payLabel="Pay $24.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(mockElementsUpdate).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Pay $24.00" })).toBeDisabled();
    });

    // B -> A while B is still in flight.
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_reversal"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );
    // Elements stays on A, so Pay A must not wait for the superseded B update.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });

    // Stripe applies B after the user already pointed Elements back at A.
    resolveUpdateB();

    await waitFor(() => {
      expect(mockElementsUpdate).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Pay ৳1,970.00" }),
      ).toBeEnabled();
    });
    expect(mockElementsUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ amount: 197000, currency: "bdt" }),
    );
  });

  it("keeps quote, Stripe Elements and the Pay label in step across a country change", async () => {
    let resolveSubmit!: () => void;
    const pendingSubmit = new Promise<{ error?: { message?: string } }>(
      (resolve) => {
        resolveSubmit = () => {
          resolve({});
        };
      },
    );
    const bdtPayload: CheckoutPayloadDto = {
      context: {
        email: "nadia@example.com",
        emailVerified: true,
        paymentMode: "stripe",
        prefillAddress: {
          fullName: "Nadia Rahman",
          phone: "+880 1711-000000",
          countryCode: "BD",
          stateDivision: "Dhaka",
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
      },
    };

    // Same currency, new country: exactly what a country change requotes in the app.
    const requotedPayload: CheckoutPayloadDto = {
      ...bdtPayload,
      quote: {
        ...bdtPayload.quote,
        countryCode: "IN",
        subtotal: 1800,
        shipping: { zoneName: "International", amount: 2500 },
        total: 4300,
      },
    };

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/api/checkout/orders")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                orderNumber: "CP-261213-0001",
                clientSecret: "pi_test_freeze_secret",
                currency: "BDT",
                subtotal: 1800,
                shipping: 2500,
                total: 4300,
                expiresAt: "2026-12-13T12:30:00.000Z",
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: requotedPayload }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();

    const { rerender } = render(
      <CurrencyProvider currency="BDT">
        <CheckoutClient
          initialPayload={bdtPayload}
          effectivePaymentMode="stripe"
          stripePublishableKey="pk_test_freeze"
        />
      </CurrencyProvider>,
    );

    const payButton = await screen.findByRole("button", {
      name: /^Pay ৳1,970/,
    });

    await user.type(screen.getByLabelText(/Street address/i), "12 Green Rd");
    await user.type(screen.getByLabelText(/City/i), "Dhaka");
    await user.type(screen.getByLabelText(/Postal code/i), "1205");

    await waitFor(() => {
      expect(payButton).toBeEnabled();
    });

    const countrySelect = screen.getByRole("combobox", {
      name: /Country/i,
    });
    const quotesBeforePay = checkoutQuoteFetches(fetchMock);

    // A country change before Pay is honoured, so the quote, the Elements
    // amount and the Pay label all move to the new shipping zone together.
    await user.selectOptions(countrySelect, "IN");

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: /Country/i })).toHaveValue(
        "IN",
      );
    });
    // Hold the submit open so we can observe the in flight state, then let the
    // confirmation finish.
    mockElementsSubmit.mockImplementation(() => pendingSubmit);
    mockConfirmPayment.mockResolvedValue({});

    const requotedPayButton = screen.getByRole("button", {
      name: /^Pay ৳4,300/,
    });
    expect(requotedPayButton.textContent).toContain("Pay");
    await waitFor(() => {
      expect(requotedPayButton).toBeEnabled();
    });
    expect(checkoutQuoteFetches(fetchMock)).toBeGreaterThan(quotesBeforePay);
    expect(mockElementsUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
      amount: 430000,
      currency: "bdt",
    });

    const updatesBeforePay = mockElementsUpdate.mock.calls.length;

    await user.click(requotedPayButton);
    await waitFor(
      () => {
        expect(mockElementsSubmit).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 },
    );

    // While the confirmation is in flight the country selector is locked, so a
    // mid flight requote cannot move Stripe Elements under the PaymentElement.
    expect(screen.getByRole("combobox", { name: /Country/i })).toBeDisabled();
    expect(mockElementsUpdate).toHaveBeenCalledTimes(updatesBeforePay);

    // The storefront currency switcher is independent of this form. It may
    // change mid flight, but the quote and Elements must stay frozen until the
    // confirmation settles.
    const fetchesBeforeCurrencySwitch = checkoutQuoteFetches(fetchMock);
    rerender(
      <CurrencyProvider currency="USD">
        <CheckoutClient
          initialPayload={bdtPayload}
          effectivePaymentMode="stripe"
          stripePublishableKey="pk_test_freeze"
        />
      </CurrencyProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Processing/ })).toBeDisabled();
    });
    expect(checkoutQuoteFetches(fetchMock)).toBe(fetchesBeforeCurrencySwitch);
    expect(mockElementsUpdate).toHaveBeenCalledTimes(updatesBeforePay);

    await act(async () => {
      resolveSubmit();
      await pendingSubmit;
    });

    await waitFor(() => {
      expect(mockConfirmPayment).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps Pay disabled while elements.update is pending and allows retrying after a rejected update without unmounting PaymentElement", async () => {
    const user = userEvent.setup();
    let resolvePendingUpdate!: () => void;
    const pendingUpdate = new Promise<void>((resolve) => {
      resolvePendingUpdate = resolve;
    });

    mockElementsUpdate
      .mockReturnValueOnce(Promise.resolve())
      .mockReturnValueOnce(pendingUpdate)
      .mockRejectedValueOnce(new Error("Stripe Elements update timeout"))
      .mockReturnValueOnce(Promise.resolve());

    const { rerender } = render(
      <StripePaymentSection
        publishableKey="pk_test_update_recovery"
        amountMinor={197000}
        currency="BDT"
        payLabel="Pay ৳1,970.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    const initialPay = screen.getByRole("button", { name: "Pay ৳1,970.00" });
    await waitFor(() => {
      expect(initialPay).toBeEnabled();
    });

    // Trigger an in-flight update (currency/amount change): Pay stays disabled until it settles
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_update_recovery"
        amountMinor={2400}
        currency="USD"
        payLabel="Pay $24.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    const usdPay = screen.getByRole("button", { name: "Pay $24.00" });
    expect(usdPay).toBeDisabled();

    resolvePendingUpdate();
    await waitFor(() => {
      expect(usdPay).toBeEnabled();
    });

    // Next update rejects: show accessible retry alert, keep PaymentElement mounted, keep Pay disabled
    rerender(
      <StripePaymentSection
        publishableKey="pk_test_update_recovery"
        amountMinor={4200}
        currency="USD"
        payLabel="Pay $42.00"
        disabled={false}
        onBeforeSubmit={() => true}
        onCreateOrder={() => Promise.resolve(makeCreatedOrder())}
        onConfirmedWithoutRedirect={vi.fn()}
      />,
    );

    const updatedPay = screen.getByRole("button", { name: "Pay $42.00" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not update the payment form/i);
    expect(alert).not.toHaveTextContent("Stripe Elements update timeout");
    expect(updatedPay).toBeDisabled();
    expect(screen.getByTestId("mock-payment-element")).toBeInTheDocument();
    expect(mockElementsMountCount.count).toBe(1);

    // Clicking Try again retries elements.update and re-enables Pay without remounting Elements
    await user.click(screen.getByRole("button", { name: /Try again/i }));

    await waitFor(() => {
      expect(mockElementsUpdate).toHaveBeenCalledTimes(4);
    });
    expect(mockElementsUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        amount: 4200,
        currency: "usd",
        allowedPaymentMethodTypes: ["card", "link"],
      }),
    );
    await waitFor(() => {
      expect(updatedPay).toBeEnabled();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockElementsMountCount.count).toBe(1);
  });
});
