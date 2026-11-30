import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CartApiError,
  addAccountCartItem,
  clearAccountCart,
  fetchAccountCart,
  mergeGuestCart,
  quoteCartLines,
  removeAccountCartItem,
  updateAccountCartItem,
} from "./api";

const PRODUCT_ID = "0194f3e0-1234-7abc-8def-012345678901";
const VARIANT_ID = "550e8400-e29b-41d4-a716-446655440000";
const GUEST_CART_ID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";

function okJson(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cart browser API client", () => {
  it("calls every cart endpoint with no-store, same-origin credentials, and an AbortSignal (AC-16)", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(okJson({ data: { lines: [], adjustments: [] } })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await quoteCartLines([
      { productId: PRODUCT_ID, variantId: VARIANT_ID, quantity: 2 },
    ]);
    await fetchAccountCart();
    await addAccountCartItem({ productId: PRODUCT_ID, variantId: VARIANT_ID });
    await updateAccountCartItem(VARIANT_ID, 3);
    await removeAccountCartItem("id/with?special");
    await clearAccountCart();
    await mergeGuestCart({ guestCartId: GUEST_CART_ID, lines: [] });

    const calls = fetchMock.mock.calls as unknown as Array<
      [string, RequestInit]
    >;
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      ["/api/cart/quote", "POST"],
      ["/api/cart", "GET"],
      ["/api/cart/items", "POST"],
      [`/api/cart/items/${VARIANT_ID}`, "PATCH"],
      ["/api/cart/items/id%2Fwith%3Fspecial", "DELETE"],
      ["/api/cart", "DELETE"],
      ["/api/cart/merge", "POST"],
    ]);

    for (const [, init] of calls) {
      expect(init.cache).toBe("no-store");
      expect(init.credentials).toBe("same-origin");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("maps 409 ITEM_UNAVAILABLE, non JSON error responses, and network errors to CartApiError (AC-13, AC-14)", async () => {
    const conflictPayload = {
      error: {
        message: "This item is no longer available.",
        code: "ITEM_UNAVAILABLE",
      },
      data: { lines: [], adjustments: [] },
    };

    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(conflictPayload), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("upstream gateway timeout", { status: 504 }),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(updateAccountCartItem(VARIANT_ID, 4)).rejects.toMatchObject({
      name: "CartApiError",
      status: 409,
      code: "ITEM_UNAVAILABLE",
      message: "This item is no longer available.",
      cartData: conflictPayload.data,
    });

    await expect(fetchAccountCart()).rejects.toMatchObject({
      status: 504,
      message: "Could not update your cart, please try again",
    });

    const err = await clearAccountCart().catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(CartApiError);
    expect((err as CartApiError).status).toBe(0);
  });
});
