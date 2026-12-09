import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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
