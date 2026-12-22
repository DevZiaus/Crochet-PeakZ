import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { usePathname } from "next/navigation";
import {
  CART_MAX_LINES,
  Currency,
  ProductType,
  type AuthUser,
  type CartLineDto,
  type CurrencyCode,
} from "@crochet-peakz/shared";
import type { SetCurrencyResult } from "../../lib/currency/actions";
import { CurrencyProvider } from "../currency/currency-provider";
import { SessionProvider } from "../auth/session-provider";
import { CartProvider } from "./cart-provider";
import { CartDrawer } from "./cart-drawer";
import { CartPageContent } from "./cart-page-content";
import { Header } from "../header";
import { PurchasePanel } from "../catalog/purchase-panel";
import {
  GUEST_CART_STORAGE_KEY,
  createEmptyGuestCart,
  useGuestCartStore,
} from "../../lib/cart/guest-cart-store";
import {
  makeProductDetail,
  makeVariant,
} from "../../test-support/catalog-fixtures";

const { toastErrorMock, setCurrencyMock } = vi.hoisted(() => ({
  toastErrorMock: vi.fn(),
  setCurrencyMock: vi.fn<
    (input: { currency: string }) => Promise<SetCurrencyResult>
  >(() => Promise.resolve({ ok: true as const })),
}));

vi.mock("sonner", () => ({
  toast: {
    error: toastErrorMock,
    success: vi.fn(),
  },
}));

vi.mock("../../lib/currency/actions", () => ({
  setCurrency: setCurrencyMock,
}));

vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    <img src={src} alt={alt} />
  ),
}));

const PRODUCT_ID = "0194f3e0-1234-7abc-8def-012345678901";
const VARIANT_ID_A = "550e8400-e29b-41d4-a716-446655440001";
const VARIANT_ID_OOAK = "550e8400-e29b-41d4-a716-446655440002";
const VARIANT_ID_DEAD = "550e8400-e29b-41d4-a716-446655440003";

const CUSTOMER: AuthUser = {
  id: "0194f3e0-9999-7abc-8def-012345678999",
  name: "Nadia Rahman",
  email: "nadia@example.com",
  role: "CUSTOMER",
  avatarUrl: null,
  emailVerified: true,
};

function makeCartLine(overrides: Partial<CartLineDto> = {}): CartLineDto {
  return {
    productId: PRODUCT_ID,
    variantId: VARIANT_ID_A,
    slug: "sunflower-bear",
    title: "Sunflower Amigurumi Bear",
    imageUrl: "https://res.cloudinary.com/demo/image/upload/bear",
    imageAlt: "A crocheted bear",
    variantLabel: "Honey Gold",
    productType: ProductType.STANDARD,
    unitPriceBdt: 1800,
    unitPriceUsd: 22,
    quantity: 1,
    maxQuantity: 5,
    status: "OK",
    addedAt: "2026-11-27T10:00:00.000Z",
    ...overrides,
  };
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderWithStorefront(
  ui: React.ReactNode,
  currency: CurrencyCode = Currency.BDT,
) {
  return render(
    <SessionProvider>
      <CurrencyProvider currency={currency}>
        <CartProvider>
          <Header />
          {ui}
          <CartDrawer />
        </CartProvider>
      </CurrencyProvider>
    </SessionProvider>,
  );
}

beforeEach(() => {
  vi.mocked(usePathname).mockReturnValue("/");
  window.localStorage.clear();
  useGuestCartStore.setState(createEmptyGuestCart());
  toastErrorMock.mockClear();
  setCurrencyMock.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Shopping cart UI and provider integration", () => {
  it("adds a variant from PurchasePanel, updates header badge, opens drawer, announces, and switches currency without refetch", async () => {
    const user = userEvent.setup();
    let quoteCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(
            jsonResponse({ error: { message: "No" } }, 401),
          );
        }
        if (url === "/api/cart/quote") {
          quoteCount += 1;
          return Promise.resolve(
            jsonResponse({ data: { lines: [makeCartLine({ quantity: 1 })] } }),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    const product = makeProductDetail({
      id: PRODUCT_ID,
      title: "Sunflower Amigurumi Bear",
      variants: [
        makeVariant({
          id: VARIANT_ID_A,
          colorName: "Honey Gold",
          stockQuantity: 5,
        }),
      ],
    });

    renderWithStorefront(<PurchasePanel product={product} currency="BDT" />);

    await user.click(screen.getByRole("button", { name: "Add to cart" }));

    const drawer = await screen.findByRole("dialog", { name: "Shopping cart" });
    expect(
      within(drawer).getByRole("link", { name: "Sunflower Amigurumi Bear" }),
    ).toHaveAttribute("href", "/shop/sunflower-bear");
    expect(within(drawer).getAllByText("৳1,800")).toHaveLength(2);
    expect(within(drawer).getByRole("status")).toHaveTextContent(
      "Added Sunflower Amigurumi Bear to your cart",
    );

    const quotesBeforeSwitch = quoteCount;

    // Close drawer with Escape and confirm header badge shows 1 item.
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Shopping cart" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Shopping cart, 1 item" }),
    ).toBeInTheDocument();

    // Switch currency in header to USD; prices update without another quote call.
    await user.click(screen.getByRole("button", { name: "Currency: ৳ BDT" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /USD/ }));
    await waitFor(() => {
      expect(setCurrencyMock).toHaveBeenCalledWith({ currency: "USD" });
    });

    // Quote count stayed identical on currency switch.
    expect(quoteCount).toBe(quotesBeforeSwitch);
  });

  it("shows lowered notices across revalidations, renders unavailable fallbacks and OOAK Qty 1, and guards Clear cart with confirm dialog", async () => {
    const user = userEvent.setup();
    let quoteCall = 0;

    useGuestCartStore.setState({
      guestCartId: "550e8400-e29b-41d4-a716-446655440099",
      updatedAt: new Date().toISOString(),
      lines: [
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_A,
          quantity: 4,
          addedAt: "2026-11-27T10:02:00.000Z",
        },
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_OOAK,
          quantity: 1,
          addedAt: "2026-11-27T10:01:00.000Z",
        },
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_DEAD,
          quantity: 1,
          addedAt: "2026-11-27T10:00:00.000Z",
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse({}, 401));
        }
        if (url === "/api/cart/quote") {
          quoteCall += 1;
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [
                  // First call reports LOWERED; second call reports OK for qty 2,
                  // yet CartProvider must retain the lowered notice in memory!
                  makeCartLine({
                    variantId: VARIANT_ID_A,
                    quantity: 2,
                    maxQuantity: 2,
                    status: quoteCall === 1 ? "LOWERED" : "OK",
                  }),
                  makeCartLine({
                    variantId: VARIANT_ID_OOAK,
                    title: "Vintage Lace Doily",
                    slug: "vintage-lace-doily",
                    productType: ProductType.ONE_OF_A_KIND,
                    unitPriceBdt: 3500,
                    unitPriceUsd: 42,
                    quantity: 1,
                    maxQuantity: 1,
                    status: "OK",
                  }),
                  makeCartLine({
                    variantId: VARIANT_ID_DEAD,
                    title: null,
                    slug: null,
                    imageUrl: null,
                    imageAlt: null,
                    variantLabel: null,
                    unitPriceBdt: null,
                    unitPriceUsd: null,
                    quantity: 1,
                    maxQuantity: 0,
                    status: "UNAVAILABLE",
                  }),
                ],
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    renderWithStorefront(<CartPageContent />);

    expect(
      await screen.findByText("Only 2 left, quantity lowered"),
    ).toBeInTheDocument();
    expect(screen.getByText("Qty 1")).toBeInTheDocument();
    expect(screen.getByText("Unavailable item")).toBeInTheDocument();
    expect(screen.getByText("No longer available")).toBeInTheDocument();
    expect(
      screen.getByText("Remove unavailable items to continue"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Checkout is coming soon"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Checkout" })).toBeDisabled();

    // Accessible item-specific stepper and remove controls (AC-17)
    expect(
      screen.getByRole("button", {
        name: "Increase quantity of Sunflower Amigurumi Bear",
      }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", {
        name: "Decrease quantity of Sunflower Amigurumi Bear",
      }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", {
        name: "Remove Vintage Lace Doily from cart",
      }),
    ).toBeInTheDocument();

    // Subtotal includes lowered Bear (2 * 1800 = 3600) + Doily (3500) = 7100, excluding unavailable.
    expect(screen.getByText("৳7,100")).toBeInTheDocument();

    // Open Clear cart dialog -> Keep items -> Clear cart -> confirms empty.
    await user.click(screen.getByRole("button", { name: "Clear cart" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove all items from your cart?",
    });
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Keep items" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", {
          name: "Remove all items from your cart?",
        }),
      ).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Clear cart" }));
    const confirmDialog2 = await screen.findByRole("dialog", {
      name: "Remove all items from your cart?",
    });
    await user.click(
      within(confirmDialog2).getByRole("button", { name: "Clear cart" }),
    );

    expect(await screen.findByText("Your cart is empty")).toBeInTheDocument();
  });

  it("shows Try again error state while preserving visitor badge count when quote fails (AC-14)", async () => {
    const user = userEvent.setup();
    useGuestCartStore.setState({
      guestCartId: "550e8400-e29b-41d4-a716-446655440099",
      updatedAt: new Date().toISOString(),
      lines: [
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_A,
          quantity: 3,
          addedAt: "2026-11-27T10:00:00.000Z",
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse({}, 401));
        }
        return Promise.reject(new Error("API offline"));
      }),
    );

    renderWithStorefront(<CartPageContent />);

    expect(
      await screen.findByText("We couldn't load your cart right now"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    // Visitor badge preserves saved count of 3 even while quote fails!
    expect(
      screen.getByRole("button", { name: "Shopping cart, 3 items" }),
    ).toBeInTheDocument();

    // Clicking Try again still leaves saved lines intact.
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(useGuestCartStore.getState().lines).toHaveLength(1);
  });

  it("merges visitor cart on sign in, auto opens drawer with dismissible banner, clears localStorage, and resets immediately on sign out (AC-11, AC-12)", async () => {
    const user = userEvent.setup();
    const originalGuestId = "550e8400-e29b-41d4-a716-446655440077";

    window.localStorage.setItem(
      GUEST_CART_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          guestCartId: originalGuestId,
          updatedAt: new Date().toISOString(),
          lines: [
            {
              productId: PRODUCT_ID,
              variantId: VARIANT_ID_A,
              quantity: 5,
              addedAt: "2026-11-27T10:00:00.000Z",
            },
          ],
        },
      }),
    );

    let mergeCalled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse(CUSTOMER, 200));
        }
        if (url === "/api/cart/merge") {
          mergeCalled = true;
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [makeCartLine({ quantity: 3, maxQuantity: 3 })],
                adjustments: [
                  {
                    variantId: VARIANT_ID_A,
                    title: "Sunflower Amigurumi Bear",
                    kind: "LOWERED",
                    quantity: 3,
                  },
                ],
              },
            }),
          );
        }
        if (url === "/api/auth/logout") {
          return Promise.resolve(jsonResponse({ ok: true }, 200));
        }
        return Promise.resolve(
          jsonResponse({ data: { lines: [], adjustments: [] } }),
        );
      }),
    );

    renderWithStorefront(<div>Storefront content</div>);

    const drawer = await screen.findByRole("dialog", { name: "Shopping cart" });
    expect(mergeCalled).toBe(true);
    const mergeRegion = within(drawer).getByRole("region", {
      name: "Cart changes after sign in",
    });
    expect(
      within(mergeRegion).getByText(
        "Some items in your cart changed when you signed in",
      ),
    ).toBeInTheDocument();
    expect(
      within(mergeRegion).getByText(
        "Sunflower Amigurumi Bear: limited to 3 available",
      ),
    ).toBeInTheDocument();

    // Browser cart was cleared and guestCartId rotated after merge succeeded!
    expect(useGuestCartStore.getState().lines).toEqual([]);
    expect(useGuestCartStore.getState().guestCartId).not.toBe(originalGuestId);

    // Dismiss the merge banner and close the drawer.
    await user.click(
      within(mergeRegion).getByRole("button", {
        name: "Dismiss cart changes notice",
      }),
    );
    expect(
      within(drawer).queryByRole("region", {
        name: "Cart changes after sign in",
      }),
    ).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Badge shows account count 3; sign out resets immediately to empty!
    expect(
      await screen.findByRole("button", { name: "Shopping cart, 3 items" }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", {
        name: "NR · Account menu for Nadia Rahman",
      }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Shopping cart, empty" }),
      ).toBeInTheDocument();
    });
  });

  it("shows Adding... while quote is pending, handles at limit, zero stock, 21st variant full cart, and error toasts (AC-1, AC-5, AC-6, AC-13)", async () => {
    const user = userEvent.setup();
    let resolvePendingQuote: ((res: Response) => void) | undefined;
    let quoteBehavior: "pending" | "at-limit" | "oos" | "full-check" | "fail" =
      "pending";

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse({}, 401));
        }
        if (url === "/api/cart/quote") {
          if (quoteBehavior === "pending") {
            return new Promise<Response>((resolve) => {
              resolvePendingQuote = resolve;
            });
          }
          if (quoteBehavior === "at-limit") {
            return Promise.resolve(
              jsonResponse({
                data: {
                  lines: [makeCartLine({ quantity: 2, maxQuantity: 2 })],
                },
              }),
            );
          }
          if (quoteBehavior === "oos") {
            return Promise.resolve(
              jsonResponse({
                data: {
                  lines: [
                    makeCartLine({
                      variantId: VARIANT_ID_DEAD,
                      quantity: 1,
                      maxQuantity: 0,
                      status: "OUT_OF_STOCK",
                    }),
                  ],
                },
              }),
            );
          }
          if (quoteBehavior === "full-check") {
            return Promise.resolve(
              jsonResponse({
                data: {
                  lines: [
                    makeCartLine({
                      variantId: VARIANT_ID_OOAK,
                      quantity: 1,
                      maxQuantity: 3,
                    }),
                  ],
                },
              }),
            );
          }
          return Promise.reject(new Error("network down"));
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    const product = makeProductDetail({
      id: PRODUCT_ID,
      title: "Sunflower Amigurumi Bear",
      variants: [
        makeVariant({
          id: VARIANT_ID_A,
          colorName: "Honey Gold",
          stockQuantity: 2,
        }),
      ],
    });

    const { unmount } = renderWithStorefront(
      <PurchasePanel product={product} currency="BDT" />,
    );

    // 1. Pending state disables button with "Adding..."
    const addButton = screen.getByRole("button", { name: "Add to cart" });
    await user.click(addButton);
    expect(screen.getByRole("button", { name: /Adding/ })).toBeDisabled();

    await act(async () => {
      resolvePendingQuote?.(
        jsonResponse({ data: { lines: [makeCartLine({ maxQuantity: 2 })] } }),
      );
      await Promise.resolve();
    });

    await screen.findByRole("dialog", { name: "Shopping cart" });
    await user.keyboard("{Escape}");

    // 2. At limit when saved qty == maxQuantity -> opens drawer with inline note, leaves qty unchanged
    useGuestCartStore.getState().setLineQuantity(VARIANT_ID_A, 2);
    quoteBehavior = "at-limit";
    await user.click(screen.getByRole("button", { name: "Add to cart" }));

    const drawer = await screen.findByRole("dialog", { name: "Shopping cart" });
    const drawerList = within(drawer).getByRole("list", { name: "Cart items" });
    expect(
      within(drawerList).getByText(
        "You already have the most we can sell of this item (2)",
      ),
    ).toBeInTheDocument();
    expect(useGuestCartStore.getState().lines[0]?.quantity).toBe(2);
    await user.keyboard("{Escape}");
    unmount();

    // 3. Zero stock on add -> toast "This item is no longer available", nothing written
    useGuestCartStore.setState(createEmptyGuestCart());
    quoteBehavior = "oos";
    renderWithStorefront(
      <PurchasePanel
        product={makeProductDetail({
          id: PRODUCT_ID,
          variants: [makeVariant({ id: VARIANT_ID_DEAD, stockQuantity: 1 })],
        })}
        currency="BDT"
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add to cart" }));
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "This item is no longer available",
      );
    });
    expect(useGuestCartStore.getState().lines).toHaveLength(0);

    // 4. Network error on add -> toast "Could not update your cart, please try again"
    quoteBehavior = "fail";
    await user.click(screen.getByRole("button", { name: "Add to cart" }));
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not update your cart, please try again",
      );
    });
    expect(useGuestCartStore.getState().lines).toHaveLength(0);

    // 5. 21st distinct variant -> toast "Your cart is full (20 items max). Remove something to add this."
    useGuestCartStore.setState({
      guestCartId: "550e8400-e29b-41d4-a716-446655440099",
      updatedAt: new Date().toISOString(),
      lines: Array.from({ length: CART_MAX_LINES }, (_, idx) => ({
        productId: PRODUCT_ID,
        variantId: `550e8400-e29b-41d4-a716-4466554401${String(idx).padStart(2, "0")}`,
        quantity: 1,
        addedAt: new Date().toISOString(),
      })),
    });
    quoteBehavior = "full-check";
    const fullScreen = renderWithStorefront(
      <PurchasePanel
        product={makeProductDetail({
          id: PRODUCT_ID,
          variants: [makeVariant({ id: VARIANT_ID_OOAK, stockQuantity: 3 })],
        })}
        currency="BDT"
      />,
    );
    const fullAddBtn = within(fullScreen.container).getByRole("button", {
      name: "Add to cart",
    });
    await user.click(fullAddBtn);
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Your cart is full (20 items max). Remove something to add this.",
      );
    });
    expect(useGuestCartStore.getState().lines).toHaveLength(CART_MAX_LINES);
  });

  it("caps visible header badge at 99+, closes drawer on route change, restores trigger focus, and syncs visitor storage events (AC-3, AC-4, AC-9, AC-17)", async () => {
    const user = userEvent.setup();
    useGuestCartStore.setState({
      guestCartId: "550e8400-e29b-41d4-a716-446655440099",
      updatedAt: new Date().toISOString(),
      lines: Array.from({ length: 10 }, (_, idx) => ({
        productId: PRODUCT_ID,
        variantId: `550e8400-e29b-41d4-a716-4466554402${String(idx).padStart(2, "0")}`,
        quantity: 10,
        addedAt: new Date().toISOString(),
      })),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse({}, 401));
        }
        return Promise.resolve(jsonResponse({ data: { lines: [] } }));
      }),
    );

    const view = renderWithStorefront(<div>Home</div>);
    const cartButton = screen.getByRole("button", {
      name: "Shopping cart, 100 items",
    });
    expect(within(cartButton).getByText("99+")).toBeInTheDocument();

    // Open drawer, close via close button -> focus returns to cart trigger button
    await user.click(cartButton);
    const drawer = await screen.findByRole("dialog", { name: "Shopping cart" });
    await user.click(
      within(drawer).getByRole("button", { name: "Close shopping cart" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Shopping cart" }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(cartButton).toHaveFocus();
    });

    // Open again and change pathname -> drawer closes automatically
    await user.click(cartButton);
    await screen.findByRole("dialog", { name: "Shopping cart" });
    vi.mocked(usePathname).mockReturnValue("/shop");
    view.rerender(
      <SessionProvider>
        <CurrencyProvider currency={Currency.BDT}>
          <CartProvider>
            <Header />
            <div>Shop</div>
            <CartDrawer />
          </CartProvider>
        </CurrencyProvider>
      </SessionProvider>,
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Shopping cart" }),
      ).not.toBeInTheDocument();
    });

    // Another tab writes to cp_cart -> storage event updates header badge
    const nextStorage = JSON.stringify({
      version: 1,
      state: {
        guestCartId: "550e8400-e29b-41d4-a716-446655440088",
        updatedAt: new Date().toISOString(),
        lines: [
          {
            productId: PRODUCT_ID,
            variantId: VARIANT_ID_A,
            quantity: 3,
            addedAt: new Date().toISOString(),
          },
        ],
      },
    });
    window.localStorage.setItem(GUEST_CART_STORAGE_KEY, nextStorage);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: GUEST_CART_STORAGE_KEY,
          newValue: nextStorage,
        }),
      );
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Shopping cart, 3 items" }),
      ).toBeInTheDocument();
    });
  });

  it("handles account skeletons, 409 ITEM_UNAVAILABLE, remove error, failed merge retry, BroadcastChannel/visibility sync, and page clear announcement (AC-7, AC-10, AC-11, AC-13, AC-14, AC-15, AC-17)", async () => {
    const user = userEvent.setup();

    // Seed visitor cart first to test failed merge retry recovery (AC-11, AC-14).
    window.localStorage.setItem(
      GUEST_CART_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          guestCartId: "550e8400-e29b-41d4-a716-446655440055",
          updatedAt: new Date().toISOString(),
          lines: [
            {
              productId: PRODUCT_ID,
              variantId: VARIANT_ID_A,
              quantity: 2,
              addedAt: new Date().toISOString(),
            },
          ],
        },
      }),
    );

    const channels: Array<{
      onmessage: ((ev: MessageEvent<unknown>) => void) | null;
    }> = [];
    class MockBroadcastChannel {
      onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
      constructor(public readonly name: string) {
        channels.push(this);
      }
      postMessage(): void {
        // Test simulates inbound messages from another tab directly via channels
      }
      close(): void {
        // No-op
      }
    }
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);

    let resolveMerge: ((res: Response) => void) | undefined;
    let mergeMode: "fail" | "pending" = "fail";
    let getCartCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input);
        const method = init?.method ?? "GET";

        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse(CUSTOMER, 200));
        }
        if (url === "/api/cart/merge") {
          if (mergeMode === "fail") {
            return Promise.reject(new Error("temporary offline"));
          }
          return new Promise<Response>((resolve) => {
            resolveMerge = resolve;
          });
        }
        if (url === `/api/cart/items/${VARIANT_ID_A}` && method === "PATCH") {
          return Promise.resolve(
            jsonResponse(
              {
                error: {
                  message: "This item is no longer available.",
                  code: "ITEM_UNAVAILABLE",
                },
                data: {
                  lines: [
                    makeCartLine({
                      variantId: VARIANT_ID_A,
                      quantity: 2,
                      maxQuantity: 0,
                      status: "OUT_OF_STOCK",
                    }),
                  ],
                  adjustments: [],
                },
              },
              409,
            ),
          );
        }
        if (url === `/api/cart/items/${VARIANT_ID_A}` && method === "DELETE") {
          return Promise.resolve(
            jsonResponse({ error: { message: "DB error" } }, 500),
          );
        }
        if (url === "/api/cart" && method === "DELETE") {
          return Promise.resolve(
            jsonResponse({ data: { lines: [], adjustments: [] } }),
          );
        }
        if (url === "/api/cart" && method === "GET") {
          getCartCalls += 1;
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [
                  makeCartLine({
                    variantId: VARIANT_ID_A,
                    quantity: 3,
                    maxQuantity: 5,
                  }),
                ],
                adjustments: [],
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    renderWithStorefront(<CartPageContent />);

    // First merge fails -> error state appears and localStorage visitor lines remain intact
    expect(
      await screen.findByText("We couldn't load your cart right now"),
    ).toBeInTheDocument();
    expect(useGuestCartStore.getState().lines).toHaveLength(1);

    // Click Try again -> skeleton shows while merge/load is in flight
    mergeMode = "pending";
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      screen.getAllByLabelText("Loading shopping cart").length,
    ).toBeGreaterThanOrEqual(1);

    await act(async () => {
      resolveMerge?.(
        jsonResponse({
          data: {
            lines: [
              makeCartLine({
                variantId: VARIANT_ID_A,
                quantity: 2,
                maxQuantity: 5,
              }),
            ],
            adjustments: [],
          },
        }),
      );
      await Promise.resolve();
    });

    expect(
      await screen.findByRole("link", { name: "Sunflower Amigurumi Bear" }),
    ).toBeInTheDocument();
    expect(useGuestCartStore.getState().lines).toHaveLength(0);

    // Increase quantity triggers 409 ITEM_UNAVAILABLE -> toast + Out of stock status on line
    await user.click(
      screen.getByRole("button", {
        name: "Increase quantity of Sunflower Amigurumi Bear",
      }),
    );
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "This item is no longer available",
      );
    });
    expect(await screen.findByText("Out of stock")).toBeInTheDocument();

    // Remove failure -> toast "Could not update your cart, please try again" and line remains
    await user.click(
      screen.getByRole("button", {
        name: "Remove Sunflower Amigurumi Bear from cart",
      }),
    );
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not update your cart, please try again",
      );
    });
    expect(
      screen.getByRole("link", { name: "Sunflower Amigurumi Bear" }),
    ).toBeInTheDocument();

    // Cross-tab BroadcastChannel message from another senderId refetches GET /api/cart; self or other-user is ignored
    const callsBeforeBroadcast = getCartCalls;
    act(() => {
      for (const ch of channels) {
        ch.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sync", userId: "other-user", senderId: "other-tab" },
          }),
        );
      }
    });
    expect(getCartCalls).toBe(callsBeforeBroadcast);

    act(() => {
      for (const ch of channels) {
        ch.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sync", userId: CUSTOMER.id, senderId: "other-tab" },
          }),
        );
      }
    });
    await waitFor(() => {
      expect(getCartCalls).toBeGreaterThan(callsBeforeBroadcast);
    });

    // visibilitychange to visible also triggers GET /api/cart refetch
    const callsBeforeVisibility = getCartCalls;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(getCartCalls).toBeGreaterThan(callsBeforeVisibility);
    });

    // Clear cart while drawer is closed announces in page-level polite status region
    await user.click(screen.getByRole("button", { name: "Clear cart" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove all items from your cart?",
    });
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Clear cart" }),
    );
    expect(await screen.findByText("Your cart is empty")).toBeInTheDocument();
    await waitFor(() => {
      const liveRegions = screen.getAllByRole("status");
      expect(
        liveRegions.some((region) =>
          region.textContent?.includes("Your cart is now empty"),
        ),
      ).toBe(true);
    });
  });

  it("renders UNAVAILABLE product titles as plain text while keeping OUT_OF_STOCK product titles linked (AC-4, AC-7)", async () => {
    useGuestCartStore.setState({
      guestCartId: "550e8400-e29b-41d4-a716-446655440066",
      updatedAt: new Date().toISOString(),
      lines: [
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_A,
          quantity: 1,
          addedAt: "2026-11-27T10:02:00.000Z",
        },
        {
          productId: PRODUCT_ID,
          variantId: VARIANT_ID_DEAD,
          quantity: 1,
          addedAt: "2026-11-27T10:01:00.000Z",
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse({}, 401));
        }
        if (url === "/api/cart/quote") {
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [
                  makeCartLine({
                    variantId: VARIANT_ID_A,
                    title: "Retired Scarf",
                    slug: "retired-scarf",
                    status: "UNAVAILABLE",
                    maxQuantity: 0,
                  }),
                  makeCartLine({
                    variantId: VARIANT_ID_DEAD,
                    title: "Sold Out Bear",
                    slug: "sold-out-bear",
                    status: "OUT_OF_STOCK",
                    maxQuantity: 0,
                  }),
                ],
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    renderWithStorefront(<CartPageContent />);

    expect(await screen.findByText("Retired Scarf")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Retired Scarf" }),
    ).not.toBeInTheDocument();

    const outOfStockLink = screen.getByRole("link", { name: "Sold Out Bear" });
    expect(outOfStockLink).toHaveAttribute("href", "/shop/sold-out-bear");
  });

  it("preserves visitor browser cart when sign in merge fails with 401 and session expires (AC-11)", async () => {
    const originalGuestId = "550e8400-e29b-41d4-a716-446655440041";
    window.localStorage.setItem(
      GUEST_CART_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          guestCartId: originalGuestId,
          updatedAt: new Date().toISOString(),
          lines: [
            {
              productId: PRODUCT_ID,
              variantId: VARIANT_ID_A,
              quantity: 2,
              addedAt: "2026-11-27T10:00:00.000Z",
            },
          ],
        },
      }),
    );

    let meCallCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url === "/api/auth/me") {
          meCallCount += 1;
          if (meCallCount === 1) {
            return Promise.resolve(jsonResponse(CUSTOMER, 200));
          }
          return Promise.resolve(
            jsonResponse({ error: { message: "Sign in to continue." } }, 401),
          );
        }
        if (url === "/api/cart/merge") {
          return Promise.resolve(
            jsonResponse({ error: { message: "Sign in to continue." } }, 401),
          );
        }
        return Promise.resolve(jsonResponse({ data: { lines: [] } }, 200));
      }),
    );

    renderWithStorefront(<div>Storefront</div>);

    expect(
      await screen.findByRole("link", { name: "Sign in to your account" }),
    ).toBeInTheDocument();

    expect(useGuestCartStore.getState().lines).toHaveLength(1);
    expect(useGuestCartStore.getState().lines[0]?.quantity).toBe(2);
    expect(useGuestCartStore.getState().guestCartId).toBe(originalGuestId);
    expect(
      screen.getByRole("button", { name: "Shopping cart, 2 items" }),
    ).toBeInTheDocument();
  });

  it("discards a stale in flight GET /api/cart that resolves after a newer quantity mutation (AC-10, AC-13)", async () => {
    const user = userEvent.setup();
    let deferNextGet = false;
    let resolveStaleGet: ((res: Response) => void) | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input);
        const method = init?.method ?? "GET";

        if (url === "/api/auth/me") {
          return Promise.resolve(jsonResponse(CUSTOMER, 200));
        }
        if (url === "/api/cart" && method === "GET") {
          if (deferNextGet) {
            return new Promise<Response>((resolve) => {
              resolveStaleGet = resolve;
            });
          }
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [
                  makeCartLine({
                    variantId: VARIANT_ID_A,
                    quantity: 1,
                    maxQuantity: 5,
                  }),
                ],
                adjustments: [],
              },
            }),
          );
        }
        if (url === `/api/cart/items/${VARIANT_ID_A}` && method === "PATCH") {
          return Promise.resolve(
            jsonResponse({
              data: {
                lines: [
                  makeCartLine({
                    variantId: VARIANT_ID_A,
                    quantity: 2,
                    maxQuantity: 5,
                  }),
                ],
                adjustments: [],
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      }),
    );

    renderWithStorefront(<CartPageContent />);

    expect(
      await screen.findByRole("button", { name: "Shopping cart, 1 item" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: "Sunflower Amigurumi Bear" }),
    ).toBeInTheDocument();

    // Start a background GET /api/cart that stays in flight while a PATCH runs.
    deferNextGet = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(resolveStaleGet).toBeDefined();
    });

    await user.click(
      screen.getByRole("button", {
        name: "Increase quantity of Sunflower Amigurumi Bear",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Shopping cart, 2 items" }),
    ).toBeInTheDocument();

    // Now the stale pre-mutation GET resolves with qty 1 and must NOT overwrite qty 2.
    await act(async () => {
      resolveStaleGet?.(
        jsonResponse({
          data: {
            lines: [
              makeCartLine({
                variantId: VARIANT_ID_A,
                quantity: 1,
                maxQuantity: 5,
              }),
            ],
            adjustments: [],
          },
        }),
      );
      await Promise.resolve();
    });

    expect(
      screen.getByRole("button", { name: "Shopping cart, 2 items" }),
    ).toBeInTheDocument();
  });
});
