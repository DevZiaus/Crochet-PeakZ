import { describe, expect, it } from "vitest";
import {
  COUNTRIES,
  calculateCheckoutLineTotal,
  calculateCheckoutTotals,
  checkoutQuerySchema,
  createCheckoutOrderSchema,
  findCountryByCode,
  isValidCountryCode,
  orderAddressInputSchema,
  orderAddressSchema,
  orderNumberParamSchema,
} from "./index.js";

describe("shared checkout contracts", () => {
  it("pins Bangladesh first and sorts all other ISO countries alphabetically by English name", () => {
    expect(COUNTRIES[0]).toEqual({ code: "BD", name: "Bangladesh" });
    expect(COUNTRIES.length).toBeGreaterThanOrEqual(240);

    const rest = COUNTRIES.slice(1);
    const sorted = [...rest].sort((a, b) => a.name.localeCompare(b.name, "en"));
    expect(rest.map((c) => c.name)).toEqual(sorted.map((c) => c.name));

    const codes = new Set(COUNTRIES.map((c) => c.code));
    expect(codes.size).toBe(COUNTRIES.length);
    expect(isValidCountryCode("bd")).toBe(true);
    expect(findCountryByCode("ca")).toEqual({ code: "CA", name: "Canada" });
    expect(isValidCountryCode("ZZ")).toBe(false);
  });

  it("validates, trims, and normalizes optional address fields to null", () => {
    const parsed = orderAddressInputSchema.parse({
      fullName: "  Nadia Rahman  ",
      phone: "  +880 1711-000000  ",
      streetAddress: "  House 12, Road 4, Dhanmondi  ",
      city: "  Dhaka ",
      stateDivision: "   ",
      postalCode: "",
      countryCode: "bd",
    });

    expect(parsed).toEqual({
      fullName: "Nadia Rahman",
      phone: "+880 1711-000000",
      streetAddress: "House 12, Road 4, Dhanmondi",
      city: "Dhaka",
      stateDivision: null,
      postalCode: null,
      countryCode: "BD",
    });
  });

  it("rejects phone numbers with invalid chars or fewer than 7 digits", () => {
    expect(
      orderAddressInputSchema.safeParse({
        fullName: "Nadia Rahman",
        phone: "++---()",
        streetAddress: "House 12, Road 4",
        city: "Dhaka",
        countryCode: "BD",
      }).success,
    ).toBe(false);

    expect(
      orderAddressInputSchema.safeParse({
        fullName: "Nadia Rahman",
        phone: "123456a",
        streetAddress: "House 12, Road 4",
        city: "Dhaka",
        countryCode: "BD",
      }).success,
    ).toBe(false);
  });

  it("validates address snapshot, query, create body, and order number", () => {
    expect(
      orderAddressSchema.safeParse({
        fullName: "Nadia Rahman",
        phone: "+8801711000000",
        streetAddress: "House 12, Road 4",
        city: "Dhaka",
        stateDivision: "Dhaka",
        postalCode: "1205",
        countryCode: "BD",
        countryName: "Bangladesh",
      }).success,
    ).toBe(true);

    expect(
      checkoutQuerySchema.parse({ currency: "USD", country: "ca" }),
    ).toEqual({ currency: "USD", country: "CA" });

    expect(
      createCheckoutOrderSchema.parse({
        currency: "BDT",
        shippingAddress: {
          fullName: "Nadia Rahman",
          phone: "+8801711000000",
          streetAddress: "House 12, Road 4",
          city: "Dhaka",
          countryCode: "BD",
        },
        notes: "   ",
        expectedTotal: 1970,
      }).notes,
    ).toBeNull();

    expect(
      orderNumberParamSchema.safeParse({ orderNumber: "CP-261201-0001" })
        .success,
    ).toBe(true);
    expect(
      orderNumberParamSchema.safeParse({ orderNumber: "CP-261201-10000" })
        .success,
    ).toBe(true);
    expect(
      orderNumberParamSchema.safeParse({ orderNumber: "CP-261201-123" })
        .success,
    ).toBe(false);
  });

  it("calculates checkout line totals and grand totals in integer minor units", () => {
    const lines = [
      {
        status: "OK" as const,
        unitPriceBdt: 1200.1,
        unitPriceUsd: 19.99,
        quantity: 2,
      },
      {
        status: "LOWERED" as const,
        unitPriceBdt: 500.2,
        unitPriceUsd: 5.02,
        quantity: 1,
      },
      {
        status: "OUT_OF_STOCK" as const,
        unitPriceBdt: 999,
        unitPriceUsd: 9.99,
        quantity: 1,
      },
    ];

    const [firstLine, , outOfStockLine] = lines;
    if (!firstLine || !outOfStockLine) {
      throw new Error("Expected checkout fixture lines");
    }

    expect(calculateCheckoutLineTotal(firstLine, "USD")).toBe(39.98);
    expect(calculateCheckoutLineTotal(outOfStockLine, "USD")).toBe(0);

    expect(calculateCheckoutTotals(lines, 20, "USD")).toEqual({
      subtotal: 45,
      shipping: 20,
      total: 65,
    });

    expect(calculateCheckoutTotals(lines, null, "BDT")).toEqual({
      subtotal: 2900.4,
      shipping: null,
      total: null,
    });
  });
});
