import {
  calculateCheckoutLineTotal,
  orderAddressSchema,
  type CartAdjustmentDto,
  type CheckoutBlocker,
  type CheckoutLineDto,
  type CheckoutQuoteDto,
  type CurrencyCode,
  type OrderAddressInput,
  type PaymentMode,
} from "@crochet-peakz/shared";
import {
  isCartExpired,
  resolveLine,
  sortLinesNewestFirst,
} from "../../domain/cart/rules.js";
import type {
  CartCatalogLookup,
  CartLineInput,
  CartVariantSnapshot,
} from "../../domain/cart/types.js";
import type { ImageUrlResolver } from "../../domain/ports/image-url-resolver.js";
import {
  calculateCheckoutDomainTotals,
  selectShippingZone,
  type SelectedShippingZone,
  type ShippingZoneSnapshot,
} from "../../domain/checkout/index.js";
import { toCartLineDto } from "../cart/mappers.js";
import type {
  CheckoutUserSnapshot,
  LoweredCartItemUpdate,
  OrderRecord,
} from "./ports.js";

/** Result of evaluating the server checkout quote against live stock and zones. */
export interface BuiltCheckoutQuote {
  quote: CheckoutQuoteDto;
  selectedZone: SelectedShippingZone | null;
  subtotalMinor: number;
  shippingMinor: number | null;
  totalMinor: number | null;
  loweredToPersist: LoweredCartItemUpdate[];
  hasUnavailableItems: boolean;
}

/**
 * Credits quantities currently reserved by the customer's own active
 * (non expired) `PENDING_PAYMENT` order back onto `CartCatalogLookup` so retries
 * on low stock or one of a kind pieces are never self blocked.
 */
function creditOwnPendingReservation(
  catalog: CartCatalogLookup,
  activePendingOrder: OrderRecord | null,
  now: Date,
): CartCatalogLookup {
  if (!activePendingOrder) {
    return catalog;
  }
  if (
    activePendingOrder.orderStatus !== "PENDING_PAYMENT" ||
    (activePendingOrder.expiresAt !== null &&
      activePendingOrder.expiresAt.getTime() <= now.getTime())
  ) {
    return catalog;
  }

  const creditedVariants = new Map<string, CartVariantSnapshot>(
    catalog.variantsById,
  );
  for (const item of activePendingOrder.items) {
    if (!item.variantId || item.quantity <= 0) {
      continue;
    }
    const existing = creditedVariants.get(item.variantId);
    if (!existing) {
      continue;
    }
    creditedVariants.set(item.variantId, {
      ...existing,
      stockQuantity: existing.stockQuantity + item.quantity,
    });
  }

  return {
    productsById: catalog.productsById,
    variantsById: creditedVariants,
  };
}

/**
 * Computes the authoritative server checkout quote from cart lines, catalog
 * snapshots, optional active pending order credit, and active shipping zones.
 */
export function buildCheckoutQuote(input: {
  cartUpdatedAt: Date | null;
  cartLines: readonly CartLineInput[];
  catalog: CartCatalogLookup;
  activePendingOrder: OrderRecord | null;
  shippingZones: readonly ShippingZoneSnapshot[];
  currency: CurrencyCode;
  countryCode: string;
  emailVerified: boolean;
  paymentMode: PaymentMode;
  imageUrls: ImageUrlResolver;
  now: Date;
}): BuiltCheckoutQuote {
  const effectiveCartLines =
    input.cartLines.length > 0 &&
    input.cartUpdatedAt !== null &&
    isCartExpired(input.cartUpdatedAt, input.now)
      ? []
      : input.cartLines;

  const creditedCatalog = creditOwnPendingReservation(
    input.catalog,
    input.activePendingOrder,
    input.now,
  );

  const ordered = sortLinesNewestFirst(effectiveCartLines);

  const loweredToPersist: LoweredCartItemUpdate[] = [];
  const adjustments: CartAdjustmentDto[] = [];
  const lines: CheckoutLineDto[] = [];
  let hasUnavailableItems = false;

  for (const line of ordered) {
    const item = resolveLine(line, creditedCatalog);
    const cartDto = toCartLineDto(item, input.imageUrls);
    if (item.status === "LOWERED") {
      loweredToPersist.push({
        variantId: item.variantId,
        previousQuantity: line.quantity,
        quantity: item.quantity,
      });
      adjustments.push({
        variantId: item.variantId,
        title: item.title,
        kind: "LOWERED",
        quantity: item.quantity,
      });
    } else if (
      item.status === "OUT_OF_STOCK" ||
      item.status === "UNAVAILABLE"
    ) {
      hasUnavailableItems = true;
    }

    lines.push({
      ...cartDto,
      lineTotal: calculateCheckoutLineTotal(cartDto, input.currency),
    });
  }

  const normalizedCountry = input.countryCode.trim().toUpperCase();
  const selectedZone = selectShippingZone(
    input.shippingZones,
    normalizedCountry,
    input.currency,
  );

  const totals = calculateCheckoutDomainTotals(
    lines,
    selectedZone ? selectedZone.amount : null,
    input.currency,
  );

  const blockers: CheckoutBlocker[] = [];
  if (lines.length === 0) {
    blockers.push("CART_EMPTY");
  }
  if (hasUnavailableItems) {
    blockers.push("CART_HAS_UNAVAILABLE_ITEMS");
  }
  if (!input.emailVerified) {
    blockers.push("EMAIL_UNVERIFIED");
  }
  if (input.paymentMode === "disabled") {
    blockers.push("PAYMENTS_DISABLED");
  }
  if (selectedZone === null) {
    blockers.push("SHIPPING_UNAVAILABLE");
  }

  return {
    quote: {
      currency: input.currency,
      countryCode: normalizedCountry,
      lines,
      subtotal: totals.subtotal,
      shipping: selectedZone
        ? { zoneName: selectedZone.name, amount: selectedZone.amount }
        : null,
      total: totals.total,
      blockers,
      adjustments,
    },
    selectedZone,
    subtotalMinor: totals.subtotalMinor,
    shippingMinor: totals.shippingMinor,
    totalMinor: totals.totalMinor,
    loweredToPersist,
    hasUnavailableItems,
  };
}

/**
 * Builds the prefilled address object from the account profile overlaid with
 * the customer's most recent non `REPLACED` order address snapshot (when valid).
 */
export function buildPrefillAddress(
  user: CheckoutUserSnapshot,
  latestShippingAddress: unknown,
): Partial<OrderAddressInput> {
  const base: Partial<OrderAddressInput> = {
    fullName: user.name,
    ...(user.phone ? { phone: user.phone } : {}),
  };

  const parsed = orderAddressSchema.safeParse(latestShippingAddress);
  if (!parsed.success) {
    return base;
  }

  const {
    fullName,
    phone,
    streetAddress,
    city,
    stateDivision,
    postalCode,
    countryCode,
  } = parsed.data;

  return {
    ...base,
    fullName,
    phone,
    streetAddress,
    city,
    stateDivision,
    postalCode,
    countryCode,
  };
}
