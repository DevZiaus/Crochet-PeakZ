import type { CurrencyCode } from "../types/index.js";
import type { CartLineDto } from "../cart/types.js";
import {
  calculateCartLineTotal,
  calculateCartSubtotal,
} from "../cart/pricing.js";

/** Result of computing checkout totals in integer minor units. */
export interface CheckoutTotals {
  /** Order subtotal in major currency units. */
  subtotal: number;
  /** Flat rate shipping in major currency units, or null when shipping is unavailable. */
  shipping: number | null;
  /** Subtotal plus shipping in major currency units, or null when shipping is unavailable. */
  total: number | null;
}

/**
 * Converts a major unit currency amount to integer minor units (poisha or cents).
 *
 * @param amount Major currency amount (up to 2 decimal places).
 * @returns Integer minor units.
 */
export function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

/**
 * Converts integer minor units (poisha or cents) back to major currency units.
 *
 * @param minor Integer minor units.
 * @returns Major currency amount.
 */
export function fromMinorUnits(minor: number): number {
  return minor / 100;
}

/**
 * Calculates a single checkout line total in the active currency.
 * Returns `0` for `OUT_OF_STOCK`, `UNAVAILABLE`, or unpriced lines.
 *
 * @param line Cart line with status, dual unit prices, and quantity.
 * @param currency Active currency.
 * @returns Line total in major currency units.
 */
export function calculateCheckoutLineTotal(
  line: Pick<
    CartLineDto,
    "status" | "unitPriceBdt" | "unitPriceUsd" | "quantity"
  >,
  currency: CurrencyCode,
): number {
  if (line.status !== "OK" && line.status !== "LOWERED") {
    return 0;
  }
  const unitPrice = currency === "BDT" ? line.unitPriceBdt : line.unitPriceUsd;
  if (unitPrice === null) {
    return 0;
  }
  return calculateCartLineTotal(unitPrice, line.quantity);
}

/**
 * Calculates checkout subtotal, shipping, and grand total in integer minor units,
 * reusing `calculateCartSubtotal`. Returns `total: null` when `shippingAmount` is `null`.
 *
 * @param lines Cart lines with status, dual unit prices, and quantity.
 * @param shippingAmount Quoted shipping amount in major units, or `null` when no zone matches.
 * @param currency Active currency.
 * @returns Major unit checkout totals.
 */
export function calculateCheckoutTotals(
  lines: readonly Pick<
    CartLineDto,
    "status" | "unitPriceBdt" | "unitPriceUsd" | "quantity"
  >[],
  shippingAmount: number | null,
  currency: CurrencyCode,
): CheckoutTotals {
  const subtotal = calculateCartSubtotal(lines, currency);
  if (shippingAmount === null) {
    return {
      subtotal,
      shipping: null,
      total: null,
    };
  }

  const shippingMinor = toMinorUnits(shippingAmount);
  const totalMinor = toMinorUnits(subtotal) + shippingMinor;

  return {
    subtotal,
    shipping: fromMinorUnits(shippingMinor),
    total: fromMinorUnits(totalMinor),
  };
}
