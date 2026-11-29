import { describe, expect, it } from "vitest";
import { ProductType } from "@crochet-peakz/shared";
import {
  formatCartAdjustment,
  formatCartBadgeCount,
  getCartButtonAriaLabel,
  getDisabledCartTypeNote,
} from "./labels";

describe("cart UI labels", () => {
  it("returns type specific notes only for non cartable product types (AC-2)", () => {
    expect(getDisabledCartTypeNote(ProductType.DIGITAL)).toBe(
      "Digital patterns are coming to the cart soon.",
    );
    expect(getDisabledCartTypeNote(ProductType.PRE_ORDER)).toBe(
      "Pre orders are not open yet.",
    );
    expect(getDisabledCartTypeNote(ProductType.CUSTOM)).toBe(
      "This piece is made to order through a custom request, coming soon.",
    );
    expect(getDisabledCartTypeNote(ProductType.STANDARD)).toBeNull();
    expect(getDisabledCartTypeNote(ProductType.ONE_OF_A_KIND)).toBeNull();
  });

  it("formats header cart button accessible labels and 99+ badge bounds (AC-3)", () => {
    expect(getCartButtonAriaLabel(-1)).toBe("Shopping cart, empty");
    expect(getCartButtonAriaLabel(0)).toBe("Shopping cart, empty");
    expect(getCartButtonAriaLabel(1)).toBe("Shopping cart, 1 item");
    expect(getCartButtonAriaLabel(2)).toBe("Shopping cart, 2 items");
    expect(getCartButtonAriaLabel(100)).toBe("Shopping cart, 100 items");

    expect(formatCartBadgeCount(0)).toBeNull();
    expect(formatCartBadgeCount(-3)).toBeNull();
    expect(formatCartBadgeCount(1)).toBe("1");
    expect(formatCartBadgeCount(99)).toBe("99");
    expect(formatCartBadgeCount(100)).toBe("99+");
  });

  it("formats merge adjustment reasons with title fallback (AC-11)", () => {
    expect(
      formatCartAdjustment({
        variantId: "v1",
        title: "Bear",
        kind: "CAPPED",
        quantity: 10,
      }),
    ).toBe("Bear: limited to 10 available");

    expect(
      formatCartAdjustment({
        variantId: "v2",
        title: "Scarf",
        kind: "LOWERED",
        quantity: 2,
      }),
    ).toBe("Scarf: limited to 2 available");

    expect(
      formatCartAdjustment({
        variantId: "v3",
        title: "Hat",
        kind: "OUT_OF_STOCK",
        quantity: 0,
      }),
    ).toBe("Hat: out of stock and removed");

    expect(
      formatCartAdjustment({
        variantId: "v4",
        title: null,
        kind: "UNAVAILABLE",
        quantity: 0,
      }),
    ).toBe("An item: no longer available and removed");

    expect(
      formatCartAdjustment({
        variantId: "v5",
        title: "Tote",
        kind: "DROPPED_CART_FULL",
        quantity: 0,
      }),
    ).toBe("Tote: left out because your cart has 20 items");
  });
});
