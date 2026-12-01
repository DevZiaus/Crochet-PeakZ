import {
  DEFAULT_COUNTRY_CODE,
  type CheckoutPayloadDto,
  type CheckoutQuery,
} from "@crochet-peakz/shared";
import type { ImageUrlResolver } from "../../domain/ports/image-url-resolver.js";
import { CheckoutApplicationError } from "./errors.js";
import { lazilyExpireUserPendingOrder } from "./expire-orders.js";
import type {
  CheckoutClock,
  CheckoutLogger,
  CheckoutRepository,
  PaymentGateway,
} from "./ports.js";
import { buildCheckoutQuote, buildPrefillAddress } from "./quote.js";

/** Dependencies for `getCheckout`, `createCheckoutOrder`, and `getCheckoutOrderStatus`. */
export interface CheckoutUseCaseDependencies {
  checkout: CheckoutRepository & {
    lowerCartItemQuantitiesSilently(
      cartId: string,
      updates: readonly { variantId: string; quantity: number }[],
    ): Promise<void>;
  };
  gateway: PaymentGateway;
  imageUrls: ImageUrlResolver;
  clock: CheckoutClock;
  logger: CheckoutLogger;
}

/**
 * Loads checkout context (email verification, payment mode, prefill address)
 * and the authoritative server quote in the active currency and country.
 */
export async function getCheckout(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  query: CheckoutQuery,
): Promise<CheckoutPayloadDto> {
  await lazilyExpireUserPendingOrder(deps, userId);

  const { user, latestShippingAddress } =
    await deps.checkout.getCustomerContext(userId);
  if (!user) {
    throw new CheckoutApplicationError(
      401,
      "INVALID_SESSION",
      "Sign in to continue.",
    );
  }

  const prefillAddress = buildPrefillAddress(user, latestShippingAddress);
  const countryCode =
    query.country ?? prefillAddress.countryCode ?? DEFAULT_COUNTRY_CODE;
  const currency = query.currency ?? "BDT";
  const now = deps.clock.now();

  const readContext = await deps.checkout.loadReadContext(userId, now);
  const built = buildCheckoutQuote({
    cartUpdatedAt: readContext.cartUpdatedAt,
    cartLines: readContext.cartLines,
    catalog: readContext.catalog,
    activePendingOrder: readContext.activePendingOrder,
    shippingZones: readContext.shippingZones,
    currency,
    countryCode,
    emailVerified: user.emailVerified,
    paymentMode: deps.gateway.mode,
    imageUrls: deps.imageUrls,
    now,
  });

  if (built.loweredToPersist.length > 0 && readContext.cartId) {
    await deps.checkout.lowerCartItemQuantitiesSilently(
      readContext.cartId,
      built.loweredToPersist,
    );
  }

  return {
    context: {
      email: user.email,
      emailVerified: user.emailVerified,
      paymentMode: deps.gateway.mode,
      prefillAddress,
    },
    quote: built.quote,
  };
}
