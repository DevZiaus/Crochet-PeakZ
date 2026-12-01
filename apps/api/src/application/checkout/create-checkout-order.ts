import {
  findCountryByCode,
  type CheckoutOrderCreateResponseDto,
  type CreateCheckoutOrderInput,
  type OrderAddress,
} from "@crochet-peakz/shared";
import {
  computeCheckoutFingerprint,
  computeOrderExpiry,
  paymentMethodTypesForCurrency,
  toMinorUnits,
} from "../../domain/checkout/index.js";
import { confirmPayment } from "./confirm-payment.js";
import {
  CheckoutApplicationError,
  InsufficientStockRollbackError,
  PaymentAmountTooSmallError,
  amountTooSmallError,
  cartNotReadyError,
  checkoutChangedError,
  emailUnverifiedError,
  paymentInProgressError,
  paymentProviderHttpError,
  paymentsDisabledError,
  shippingUnavailableError,
} from "./errors.js";
import { lazilyExpireUserPendingOrder } from "./expire-orders.js";
import type { CheckoutUseCaseDependencies } from "./get-checkout.js";
import type { OrderRecord, PaymentIntentSnapshot } from "./ports.js";
import { buildCheckoutQuote } from "./quote.js";

function buildOrderAddressSnapshot(
  input: CreateCheckoutOrderInput["shippingAddress"],
): OrderAddress {
  const country = findCountryByCode(input.countryCode);
  return {
    ...input,
    countryCode: input.countryCode.toUpperCase(),
    countryName: country?.name ?? input.countryCode.toUpperCase(),
  };
}

function buildOrderFingerprint(
  built: ReturnType<typeof buildCheckoutQuote>,
  input: CreateCheckoutOrderInput,
): string {
  return computeCheckoutFingerprint({
    currency: input.currency,
    lines: built.quote.lines.map((line) => ({
      variantId: line.variantId,
      quantity: line.quantity,
      unitPriceMinor: toMinorUnits(
        input.currency === "BDT"
          ? (line.unitPriceBdt ?? 0)
          : (line.unitPriceUsd ?? 0),
      ),
    })),
    shippingMinor: built.shippingMinor ?? 0,
    address: input.shippingAddress,
  });
}

async function createAndRecordIntentForOrder(
  deps: CheckoutUseCaseDependencies,
  order: OrderRecord,
  receiptEmail: string,
  attempt: number,
  cancelOnFailure: boolean,
): Promise<PaymentIntentSnapshot> {
  const now = deps.clock.now();
  let intent: PaymentIntentSnapshot;
  try {
    intent = await deps.gateway.createPaymentIntent({
      amountMinor: toMinorUnits(order.totalAmount),
      currency: order.currency,
      paymentMethodTypes: paymentMethodTypesForCurrency(order.currency),
      receiptEmail,
      metadata: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        userId: order.userId,
      },
      idempotencyKey: `order:${order.id}:pi:${attempt}`,
    });
  } catch (error) {
    if (cancelOnFailure) {
      await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason: "PAYMENT_FAILED",
        now,
      });
    }
    if (error instanceof PaymentAmountTooSmallError) {
      throw amountTooSmallError();
    }
    throw paymentProviderHttpError();
  }

  await deps.checkout.recordPaymentAttempt({
    orderId: order.id,
    providerReference: intent.id,
    amount: order.totalAmount,
    currency: order.currency,
  });

  return intent;
}

async function reusePendingOrder(
  deps: CheckoutUseCaseDependencies,
  order: OrderRecord,
  receiptEmail: string,
  notes: string | null,
  expectedTotalMinor: number,
  freshQuote: ReturnType<typeof buildCheckoutQuote>["quote"],
): Promise<CheckoutOrderCreateResponseDto> {
  const now = deps.clock.now();
  const nextExpiresAt = computeOrderExpiry(now);

  // Crash recovery: order was created but process crashed before inserting a Payment row.
  if (order.payments.length === 0) {
    if (toMinorUnits(order.totalAmount) !== expectedTotalMinor) {
      throw checkoutChangedError(freshQuote);
    }

    const intent = await createAndRecordIntentForOrder(
      deps,
      order,
      receiptEmail,
      1,
      false,
    );
    const persisted = await deps.checkout.findOrderById(order.id);
    const paymentRow = persisted?.payments.find(
      (p) => p.providerReference === intent.id,
    );
    if (paymentRow) {
      await deps.checkout.markOrderAndPaymentReused({
        orderId: order.id,
        paymentId: paymentRow.id,
        expiresAt: nextExpiresAt,
        notes,
        now,
      });
    }

    if (!intent.clientSecret) {
      throw paymentProviderHttpError();
    }

    return {
      orderNumber: order.orderNumber,
      clientSecret: intent.clientSecret,
      currency: order.currency,
      subtotal: order.subtotalAmount,
      shipping: order.shippingAmount,
      total: order.totalAmount,
      expiresAt: nextExpiresAt.toISOString(),
    };
  }

  const lastPayment = order.payments.at(-1);
  if (!lastPayment) {
    throw paymentProviderHttpError();
  }
  let intent: PaymentIntentSnapshot;
  try {
    intent = await deps.gateway.retrievePaymentIntent(
      lastPayment.providerReference,
    );
  } catch {
    throw paymentProviderHttpError();
  }

  if (intent.status === "processing" || intent.status === "succeeded") {
    if (intent.status === "succeeded") {
      await confirmPayment(deps, {
        orderId: order.id,
        providerReference: intent.id,
        amountReceivedMinor: intent.amountReceived,
        currency: intent.currency,
        source: "reconcile",
      }).catch(() => undefined);
    }
    throw paymentInProgressError(order.orderNumber);
  }

  if (toMinorUnits(order.totalAmount) !== expectedTotalMinor) {
    throw checkoutChangedError(freshQuote);
  }

  if (intent.status === "canceled") {
    await deps.checkout.markPaymentCancelled(lastPayment.id);
    const nextAttempt = order.payments.length + 1;
    const freshIntent = await createAndRecordIntentForOrder(
      deps,
      order,
      receiptEmail,
      nextAttempt,
      false,
    );
    const persisted = await deps.checkout.findOrderById(order.id);
    const freshPaymentRow = persisted?.payments.find(
      (p) => p.providerReference === freshIntent.id,
    );
    if (freshPaymentRow) {
      await deps.checkout.markOrderAndPaymentReused({
        orderId: order.id,
        paymentId: freshPaymentRow.id,
        expiresAt: nextExpiresAt,
        notes,
        now,
      });
    }

    if (!freshIntent.clientSecret) {
      throw paymentProviderHttpError();
    }

    deps.logger.info("checkout.order_reused_fresh_intent", {
      orderNumber: order.orderNumber,
      paymentIntentId: freshIntent.id,
      attempt: nextAttempt,
    });

    return {
      orderNumber: order.orderNumber,
      clientSecret: freshIntent.clientSecret,
      currency: order.currency,
      subtotal: order.subtotalAmount,
      shipping: order.shippingAmount,
      total: order.totalAmount,
      expiresAt: nextExpiresAt.toISOString(),
    };
  }

  await deps.checkout.markOrderAndPaymentReused({
    orderId: order.id,
    paymentId: lastPayment.id,
    expiresAt: nextExpiresAt,
    notes,
    now,
  });

  if (!intent.clientSecret) {
    throw paymentProviderHttpError();
  }

  deps.logger.info("checkout.order_reused", {
    orderNumber: order.orderNumber,
    paymentIntentId: intent.id,
  });

  return {
    orderNumber: order.orderNumber,
    clientSecret: intent.clientSecret,
    currency: order.currency,
    subtotal: order.subtotalAmount,
    shipping: order.shippingAmount,
    total: order.totalAmount,
    expiresAt: nextExpiresAt.toISOString(),
  };
}

/**
 * Inspects and cancels an existing order's PaymentIntent at Stripe BEFORE any
 * replacement DB transaction starts. Throws `PAYMENT_IN_PROGRESS` (409) or
 * `PAYMENT_PROVIDER_ERROR` (502) without mutating the database.
 */
async function cancelPriorPendingIntentAtStripe(
  deps: CheckoutUseCaseDependencies,
  priorOrder: OrderRecord,
): Promise<void> {
  const activePayment = [...priorOrder.payments]
    .reverse()
    .find((payment) => payment.status !== "CANCELLED");

  if (!activePayment) {
    return;
  }

  let current: PaymentIntentSnapshot;
  try {
    current = await deps.gateway.retrievePaymentIntent(
      activePayment.providerReference,
    );
  } catch {
    throw paymentProviderHttpError();
  }

  if (current.status === "processing" || current.status === "succeeded") {
    if (current.status === "succeeded") {
      await confirmPayment(deps, {
        orderId: priorOrder.id,
        providerReference: current.id,
        amountReceivedMinor: current.amountReceived,
        currency: current.currency,
        source: "reconcile",
      }).catch(() => undefined);
    }
    throw paymentInProgressError(priorOrder.orderNumber);
  }

  if (current.status === "canceled") {
    return;
  }

  let cancelled: PaymentIntentSnapshot;
  try {
    cancelled = await deps.gateway.cancelPaymentIntent(current.id);
  } catch {
    throw paymentProviderHttpError();
  }

  if (cancelled.status === "processing" || cancelled.status === "succeeded") {
    throw paymentInProgressError(priorOrder.orderNumber);
  }
}

/**
 * Creates, reuses, or replaces a customer's `PENDING_PAYMENT` order and returns
 * a live Stripe PaymentIntent `clientSecret` following Spec 0009 AC-8, AC-9,
 * and AC-10.
 */
export async function createCheckoutOrder(
  deps: CheckoutUseCaseDependencies,
  userId: string,
  input: CreateCheckoutOrderInput,
): Promise<CheckoutOrderCreateResponseDto> {
  // 1. Precondition: payments enabled
  if (deps.gateway.mode === "disabled") {
    throw paymentsDisabledError();
  }

  // 2. Precondition: authenticated & verified email
  const { user } = await deps.checkout.getCustomerContext(userId);
  if (!user) {
    throw new CheckoutApplicationError(
      401,
      "INVALID_SESSION",
      "Sign in to continue.",
    );
  }
  if (!user.emailVerified) {
    throw emailUnverifiedError();
  }

  await lazilyExpireUserPendingOrder(deps, userId);

  const expectedTotalMinor = toMinorUnits(input.expectedTotal);
  const addressSnapshot = buildOrderAddressSnapshot(input.shippingAddress);

  // Bounded 2 attempt loop handles the rare case where a concurrent request
  // inserts a pending order between our unlocked pre-check and acquiring the cart lock.
  let cancelledPriorOrderId: string | null = null;

  for (let pass = 0; pass < 2; pass += 1) {
    const preNow = deps.clock.now();
    const preRead = await deps.checkout.loadReadContext(userId, preNow);
    const preBuilt = buildCheckoutQuote({
      cartUpdatedAt: preRead.cartUpdatedAt,
      cartLines: preRead.cartLines,
      catalog: preRead.catalog,
      activePendingOrder: preRead.activePendingOrder,
      shippingZones: preRead.shippingZones,
      currency: input.currency,
      countryCode: input.shippingAddress.countryCode,
      emailVerified: user.emailVerified,
      paymentMode: deps.gateway.mode,
      imageUrls: deps.imageUrls,
      now: preNow,
    });

    // 3. Precondition: shipping available
    if (preBuilt.selectedZone === null || preBuilt.totalMinor === null) {
      throw shippingUnavailableError();
    }

    // 4. Precondition: cart ready (empty cart -> 422; newly sold out item whose
    //    removal changes total vs expectedTotal -> 409 CHECKOUT_CHANGED per AC-9)
    if (preBuilt.quote.lines.length === 0) {
      throw cartNotReadyError();
    }
    if (preBuilt.hasUnavailableItems) {
      if (preBuilt.totalMinor !== expectedTotalMinor) {
        throw checkoutChangedError(preBuilt.quote);
      }
      throw cartNotReadyError();
    }

    const preFingerprint = buildOrderFingerprint(preBuilt, input);
    const existingPending = preRead.activePendingOrder;

    // 5. Inspect existing pending order OUTSIDE DB tx (PAYMENT_IN_PROGRESS before CHECKOUT_CHANGED)
    if (existingPending) {
      if (existingPending.checkoutFingerprint === preFingerprint) {
        if (preBuilt.loweredToPersist.length > 0 && preRead.cartId) {
          await deps.checkout.lowerCartItemQuantitiesSilently(
            preRead.cartId,
            preBuilt.loweredToPersist,
          );
          throw checkoutChangedError(preBuilt.quote);
        }
        return reusePendingOrder(
          deps,
          existingPending,
          user.email,
          input.notes,
          expectedTotalMinor,
          preBuilt.quote,
        );
      }

      if (cancelledPriorOrderId !== existingPending.id) {
        await cancelPriorPendingIntentAtStripe(deps, existingPending);
        cancelledPriorOrderId = existingPending.id;
      }
    }

    // 6. Check quote drift before entering lock if obvious (still re-checked inside lock)
    if (
      preBuilt.loweredToPersist.length > 0 ||
      preBuilt.totalMinor !== expectedTotalMinor
    ) {
      if (preBuilt.loweredToPersist.length > 0 && preRead.cartId) {
        await deps.checkout.lowerCartItemQuantitiesSilently(
          preRead.cartId,
          preBuilt.loweredToPersist,
        );
      }
      throw checkoutChangedError(preBuilt.quote);
    }

    // 7. Lock customer cart row, re-validate, reserve stock in sorted variantId order, commit order
    type LockOutcome =
      | { kind: "CREATED"; order: OrderRecord }
      | {
          kind: "CHANGED";
          quote: ReturnType<typeof buildCheckoutQuote>["quote"];
          lowered: { variantId: string; quantity: number }[];
          cartId: string | null;
        }
      | {
          kind: "REUSE";
          order: OrderRecord;
          quote: ReturnType<typeof buildCheckoutQuote>["quote"];
        }
      | { kind: "RETRY_REPLACE" };

    let outcome: LockOutcome;
    try {
      const txNow = deps.clock.now();
      outcome = await deps.checkout.withLockedCustomerCart(
        userId,
        txNow,
        async (tx): Promise<LockOutcome> => {
          const lockedBuilt = buildCheckoutQuote({
            cartUpdatedAt: tx.context.cartUpdatedAt,
            cartLines: tx.context.cartLines,
            catalog: tx.context.catalog,
            activePendingOrder: tx.context.activePendingOrder,
            shippingZones: tx.context.shippingZones,
            currency: input.currency,
            countryCode: input.shippingAddress.countryCode,
            emailVerified: user.emailVerified,
            paymentMode: deps.gateway.mode,
            imageUrls: deps.imageUrls,
            now: txNow,
          });

          if (
            lockedBuilt.selectedZone === null ||
            lockedBuilt.totalMinor === null
          ) {
            throw shippingUnavailableError();
          }

          if (lockedBuilt.quote.lines.length === 0) {
            throw cartNotReadyError();
          }
          if (lockedBuilt.hasUnavailableItems) {
            if (lockedBuilt.totalMinor !== expectedTotalMinor) {
              return {
                kind: "CHANGED",
                quote: lockedBuilt.quote,
                lowered: lockedBuilt.loweredToPersist,
                cartId: tx.context.cartId,
              };
            }
            throw cartNotReadyError();
          }

          const lockedFingerprint = buildOrderFingerprint(lockedBuilt, input);
          const lockedPending = tx.context.activePendingOrder;

          if (lockedPending) {
            if (lockedPending.checkoutFingerprint === lockedFingerprint) {
              return {
                kind: "REUSE",
                order: lockedPending,
                quote: lockedBuilt.quote,
              };
            }
            if (cancelledPriorOrderId !== lockedPending.id) {
              return { kind: "RETRY_REPLACE" };
            }
          }

          if (
            lockedBuilt.loweredToPersist.length > 0 ||
            lockedBuilt.totalMinor !== expectedTotalMinor
          ) {
            return {
              kind: "CHANGED",
              quote: lockedBuilt.quote,
              lowered: lockedBuilt.loweredToPersist,
              cartId: tx.context.cartId,
            };
          }

          const totalAmount = lockedBuilt.quote.total;
          if (totalAmount === null) {
            throw shippingUnavailableError();
          }

          const expiresAt = computeOrderExpiry(txNow);
          const committed = await tx.createOrReplacePendingOrder({
            replaceOrder: lockedPending
              ? {
                  id: lockedPending.id,
                  items: lockedPending.items
                    .filter(
                      (item): item is typeof item & { variantId: string } =>
                        item.variantId !== null,
                    )
                    .map((item) => ({
                      variantId: item.variantId,
                      quantity: item.quantity,
                    })),
                }
              : null,
            newOrder: {
              userId,
              currency: input.currency,
              subtotalAmount: lockedBuilt.quote.subtotal,
              shippingAmount: lockedBuilt.selectedZone.amount,
              totalAmount,
              shippingAddress: addressSnapshot,
              notes: input.notes,
              expiresAt,
              checkoutFingerprint: lockedFingerprint,
              items: lockedBuilt.quote.lines.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                productTitle: line.title ?? "Item",
                variantDescription: line.variantLabel,
                unitPrice:
                  input.currency === "BDT"
                    ? (line.unitPriceBdt ?? 0)
                    : (line.unitPriceUsd ?? 0),
                quantity: line.quantity,
                totalPrice: line.lineTotal,
              })),
              now: txNow,
            },
          });

          if (committed.status === "INSUFFICIENT_STOCK") {
            return {
              kind: "CHANGED",
              quote: lockedBuilt.quote,
              lowered: [],
              cartId: tx.context.cartId,
            };
          }

          return { kind: "CREATED", order: committed.order };
        },
      );
    } catch (error) {
      if (error instanceof InsufficientStockRollbackError) {
        const freshNow = deps.clock.now();
        const freshRead = await deps.checkout.loadReadContext(userId, freshNow);
        const freshBuilt = buildCheckoutQuote({
          cartUpdatedAt: freshRead.cartUpdatedAt,
          cartLines: freshRead.cartLines,
          catalog: freshRead.catalog,
          activePendingOrder: freshRead.activePendingOrder,
          shippingZones: freshRead.shippingZones,
          currency: input.currency,
          countryCode: input.shippingAddress.countryCode,
          emailVerified: user.emailVerified,
          paymentMode: deps.gateway.mode,
          imageUrls: deps.imageUrls,
          now: freshNow,
        });
        if (freshBuilt.loweredToPersist.length > 0 && freshRead.cartId) {
          await deps.checkout.lowerCartItemQuantitiesSilently(
            freshRead.cartId,
            freshBuilt.loweredToPersist,
          );
        }
        throw checkoutChangedError(freshBuilt.quote);
      }
      throw error;
    }

    if (outcome.kind === "RETRY_REPLACE") {
      continue;
    }

    if (outcome.kind === "REUSE") {
      return reusePendingOrder(
        deps,
        outcome.order,
        user.email,
        input.notes,
        expectedTotalMinor,
        outcome.quote,
      );
    }

    if (outcome.kind === "CHANGED") {
      if (outcome.lowered.length > 0 && outcome.cartId) {
        await deps.checkout.lowerCartItemQuantitiesSilently(
          outcome.cartId,
          outcome.lowered,
        );
      }
      throw checkoutChangedError(outcome.quote);
    }

    // 8. Order committed! Create Stripe PaymentIntent outside the transaction.
    const order = outcome.order;
    const intent = await createAndRecordIntentForOrder(
      deps,
      order,
      user.email,
      1,
      true,
    );

    if (!intent.clientSecret) {
      await deps.checkout.cancelPendingOrderAndReleaseStock({
        orderId: order.id,
        reason: "PAYMENT_FAILED",
        now: deps.clock.now(),
      });
      throw paymentProviderHttpError();
    }

    deps.logger.info("checkout.order_created", {
      orderNumber: order.orderNumber,
      paymentIntentId: intent.id,
      currency: order.currency,
      totalAmount: order.totalAmount,
      replacedOrderId: cancelledPriorOrderId,
    });

    return {
      orderNumber: order.orderNumber,
      clientSecret: intent.clientSecret,
      currency: order.currency,
      subtotal: order.subtotalAmount,
      shipping: order.shippingAmount,
      total: order.totalAmount,
      expiresAt: (
        order.expiresAt ?? computeOrderExpiry(deps.clock.now())
      ).toISOString(),
    };
  }

  throw paymentProviderHttpError();
}
