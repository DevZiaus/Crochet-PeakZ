import { randomUUID } from "node:crypto";
import {
  orderAddressSchema,
  ORDER_CANCEL_REASON_MESSAGES,
  type CurrencyCode,
  type OrderCancelReason,
  type PaymentRefundStatus,
} from "@crochet-peakz/shared";
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";
import type {
  CartCatalogLookup,
  CartLineInput,
  CartProductSnapshot,
  CartVariantSnapshot,
} from "../../domain/cart/types.js";
import {
  canTransitionRefundStatus,
  classifyPaymentSuccess,
  computeSortedStockDeltas,
  formatOrderNumber,
  getDhakaDateParts,
  PAYMENT_FAILURE_CLOCK_TOLERANCE_MS,
  sortVariantQuantities,
  truncateToStripeSecond,
  type ShippingZoneSnapshot,
} from "../../domain/checkout/index.js";
import { InsufficientStockRollbackError } from "../../application/checkout/errors.js";
import { computeEstimatedDeliveryWindow } from "../../domain/orders/index.js";
import { consoleCheckoutLogger } from "../payments/console-checkout-logger.js";
import type {
  CheckoutCartContext,
  CheckoutLogger,
  CheckoutRepository,
  CheckoutUserSnapshot,
  CommitOrderTxResult,
  ConfirmPaymentTxResult,
  LockedCustomerCartTx,
  LoweredCartItemUpdate,
  OrderRecord,
  OrderSummaryRecord,
  PaymentRecord,
  RecordPaymentAttemptIfPendingResult,
  ReusePendingOrderResult,
  WebhookEventClaimResult,
} from "../../application/checkout/ports.js";

/** Maximum recent non `REPLACED` orders with a non null address scanned for prefill. */
export const CHECKOUT_PREFILL_ORDER_SCAN_LIMIT = 20;

/** Window during which an unprocessed duplicate webhook claim is still treated as in flight. */
export const WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS = 60_000;

/** Internal error when a customer session references a deleted user row. */
class InvalidCheckoutSessionError extends Error {
  constructor() {
    super("Your session is no longer valid.");
    this.name = "InvalidCheckoutSessionError";
  }
}

interface LockedCartRow {
  id: string;
  updatedAt: Date;
}

interface LockedOrderRow {
  id: string;
  orderNumber: string;
  userId: string;
  orderStatus: OrderRecord["orderStatus"];
  paymentStatus: OrderRecord["paymentStatus"];
  cancelReason: OrderCancelReason | null;
  expiresAt?: Date | null;
}

interface LockedVariantStockRow {
  id: string;
  stockQuantity: number;
}

interface CounterRow {
  lastValue: number;
}

const ORDER_ITEMS_INCLUDE = {
  orderBy: [{ id: "asc" as const }],
  include: {
    product: {
      select: {
        slug: true,
        isActive: true,
        deletedAt: true,
        leadTimeDays: true,
        images: {
          orderBy: [
            { isPrimary: "desc" as const },
            { displayOrder: "asc" as const },
            { id: "asc" as const },
          ],
          take: 1,
          select: { imageUrl: true },
        },
      },
    },
  },
};

const ORDER_PAYMENTS_INCLUDE = {
  orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
};

const ORDER_STATUS_EVENTS_INCLUDE = {
  orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
};

/**
 * Checkout transitions and status polling do not read the status event
 * history, so the default order include leaves it out. Detail reads opt in
 * with `ORDER_INCLUDE_WITH_EVENTS`.
 */
const ORDER_INCLUDE = {
  items: ORDER_ITEMS_INCLUDE,
  payments: ORDER_PAYMENTS_INCLUDE,
};

const ORDER_INCLUDE_WITH_EVENTS = {
  ...ORDER_INCLUDE,
  statusEvents: ORDER_STATUS_EVENTS_INCLUDE,
};

type PrismaOrderWithRelations = Prisma.OrderGetPayload<{
  include: typeof ORDER_INCLUDE_WITH_EVENTS;
}>;

type PrismaOrderWithoutEvents = Prisma.OrderGetPayload<{
  include: typeof ORDER_INCLUDE;
}>;

function mapPayment(
  row: PrismaOrderWithRelations["payments"][number],
): PaymentRecord {
  return {
    id: row.id,
    orderId: row.orderId,
    providerReference: row.providerReference,
    amount: row.amount.toNumber(),
    currency: row.currency,
    status: row.status,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    lastStripeEventCreatedAt: row.lastStripeEventCreatedAt,
    failureFingerprint: row.failureFingerprint ?? null,
    refundId: row.refundId,
    refundStatus: row.refundStatus,
    refundFailureReason: row.refundFailureReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapOrder(
  row: PrismaOrderWithoutEvents | PrismaOrderWithRelations,
): OrderRecord {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    userId: row.userId,
    currency: row.currency,
    subtotalAmount: row.subtotalAmount.toNumber(),
    shippingAmount: row.shippingAmount.toNumber(),
    discountAmount: row.discountAmount.toNumber(),
    totalAmount: row.totalAmount.toNumber(),
    orderStatus: row.orderStatus,
    paymentStatus: row.paymentStatus,
    paymentGateway: row.paymentGateway,
    transactionId: row.transactionId,
    shippingAddress: row.shippingAddress,
    billingAddress: row.billingAddress,
    digitalOnly: row.digitalOnly,
    notes: row.notes,
    expiresAt: row.expiresAt,
    checkoutFingerprint: row.checkoutFingerprint,
    paidAt: row.paidAt,
    estimatedDeliveryMin: row.estimatedDeliveryMin,
    estimatedDeliveryMax: row.estimatedDeliveryMax,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    courierName: row.courierName,
    trackingNumber: row.trackingNumber,
    trackingUrl: row.trackingUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: row.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      variantId: item.variantId,
      productTitle: item.productTitle,
      productSlug: item.productSlug,
      variantDescription: item.variantDescription,
      imageKey: item.imageKey,
      unitPrice: item.unitPrice.toNumber(),
      quantity: item.quantity,
      totalPrice: item.totalPrice.toNumber(),
      isDigital: item.isDigital,
      product: {
        slug: item.product.slug,
        isActive: item.product.isActive,
        deletedAt: item.product.deletedAt,
        leadTimeDays: item.product.leadTimeDays,
        primaryImageUrl: item.product.images[0]?.imageUrl ?? null,
      },
    })),
    payments: row.payments.map(mapPayment),
    statusEvents:
      "statusEvents" in row
        ? row.statusEvents.map((event) => ({
            id: event.id,
            status: event.status,
            note: event.note,
            createdAt: event.createdAt,
          }))
        : [],
  };
}

async function loadCatalogSnapshots(
  client: PrismaClient | Prisma.TransactionClient,
  productIds: readonly string[],
  variantIds: readonly string[],
): Promise<CartCatalogLookup> {
  const uniqueProductIds = [...new Set(productIds)];
  const uniqueVariantIds = [...new Set(variantIds)];

  const [products, variants] = await Promise.all([
    uniqueProductIds.length === 0
      ? Promise.resolve([])
      : client.product.findMany({
          where: { id: { in: uniqueProductIds } },
          select: {
            id: true,
            slug: true,
            title: true,
            productType: true,
            priceBdt: true,
            priceUsd: true,
            isActive: true,
            deletedAt: true,
            images: {
              orderBy: [
                { isPrimary: "desc" },
                { displayOrder: "asc" },
                { id: "asc" },
              ],
              select: {
                id: true,
                imageUrl: true,
                altText: true,
                isPrimary: true,
                displayOrder: true,
              },
            },
          },
        }),
    uniqueVariantIds.length === 0
      ? Promise.resolve([])
      : client.productVariant.findMany({
          where: { id: { in: uniqueVariantIds } },
          select: {
            id: true,
            productId: true,
            colorName: true,
            sizeLabel: true,
            yarnType: true,
            stockQuantity: true,
            additionalPriceBdt: true,
            additionalPriceUsd: true,
          },
        }),
  ]);

  const productsById = new Map<string, CartProductSnapshot>();
  for (const row of products) {
    productsById.set(row.id, {
      id: row.id,
      slug: row.slug,
      title: row.title,
      productType: row.productType,
      priceBdt: row.priceBdt.toNumber(),
      priceUsd: row.priceUsd.toNumber(),
      isActive: row.isActive,
      deletedAt: row.deletedAt,
      images: row.images.map((image) => ({
        id: image.id,
        imageUrl: image.imageUrl,
        altText: image.altText,
        isPrimary: image.isPrimary,
        displayOrder: image.displayOrder,
      })),
    });
  }

  const variantsById = new Map<string, CartVariantSnapshot>();
  for (const row of variants) {
    variantsById.set(row.id, {
      id: row.id,
      productId: row.productId,
      colorName: row.colorName,
      sizeLabel: row.sizeLabel,
      yarnType: row.yarnType,
      stockQuantity: row.stockQuantity,
      additionalPriceBdt: row.additionalPriceBdt.toNumber(),
      additionalPriceUsd: row.additionalPriceUsd.toNumber(),
    });
  }

  return { productsById, variantsById };
}

async function loadActiveShippingZones(
  client: PrismaClient | Prisma.TransactionClient,
): Promise<ShippingZoneSnapshot[]> {
  const rows = await client.shippingZone.findMany({
    where: { isActive: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    countries: row.countries,
    baseRateBdt: row.baseRateBdt.toNumber(),
    baseRateUsd: row.baseRateUsd.toNumber(),
    isActive: row.isActive,
    createdAt: row.createdAt,
  }));
}

async function claimSucceededPaymentAttempt(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    providerReference: string;
    amount: number;
    currency: CurrencyCode;
    now: Date;
  },
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "payments" (
      "id",
      "order_id",
      "gateway",
      "provider_reference",
      "amount",
      "currency",
      "status",
      "failure_code",
      "failure_message",
      "created_at",
      "updated_at"
    )
    VALUES (
      ${randomUUID()},
      ${input.orderId},
      'STRIPE',
      ${input.providerReference},
      ${input.amount},
      ${input.currency}::currency_code,
      'SUCCEEDED',
      NULL,
      NULL,
      ${input.now},
      ${input.now}
    )
    ON CONFLICT ("provider_reference") DO UPDATE
    SET "status" = 'SUCCEEDED',
        "failure_code" = NULL,
        "failure_message" = NULL,
        "updated_at" = ${input.now}
  `;
}

async function deletePurchasedCartItemsUnlocked(
  tx: Prisma.TransactionClient,
  userId: string,
  variantIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(variantIds)];
  if (uniqueIds.length === 0) {
    return;
  }

  // Intentionally avoids FOR UPDATE on `carts` so order confirmation never
  // creates an `orders` -> `carts` lock order inversion.
  await tx.$executeRaw`
    DELETE FROM "cart_items"
    WHERE "cart_id" = (SELECT "id" FROM "carts" WHERE "user_id" = ${userId})
      AND "variant_id" = ANY(${uniqueIds}::text[])
  `;
}

/**
 * Prisma + PostgreSQL implementation of {@link CheckoutRepository}.
 *
 * Enforces single pending order serialization via `carts` `FOR UPDATE`,
 * deadlock free sorted `variantId` stock mutations, atomic `Asia/Dhaka` daily
 * order counters, and single row locked order transitions.
 */
export class PrismaCheckoutRepository implements CheckoutRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly logger: Pick<
      CheckoutLogger,
      "warn"
    > = consoleCheckoutLogger,
  ) {}

  async findCustomerProfile(
    userId: string,
  ): Promise<CheckoutUserSnapshot | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        emailVerified: true,
      },
    });
  }

  async getCustomerContext(userId: string): Promise<{
    user: CheckoutUserSnapshot | null;
    latestShippingAddress: unknown;
  }> {
    const user = await this.findCustomerProfile(userId);
    if (!user) {
      return { user: null, latestShippingAddress: null };
    }

    const recentOrders = await this.prisma.order.findMany({
      where: {
        userId,
        OR: [{ cancelReason: null }, { cancelReason: { not: "REPLACED" } }],
        shippingAddress: { not: Prisma.AnyNull },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: CHECKOUT_PREFILL_ORDER_SCAN_LIMIT,
      select: { id: true, shippingAddress: true },
    });

    let latestShippingAddress: unknown = null;
    for (const order of recentOrders) {
      if (
        order.shippingAddress !== null &&
        orderAddressSchema.safeParse(order.shippingAddress).success
      ) {
        latestShippingAddress = order.shippingAddress;
        break;
      }
    }

    return {
      user,
      latestShippingAddress,
    };
  }

  async loadReadContext(
    userId: string,
    _now: Date,
  ): Promise<CheckoutCartContext> {
    const [cart, pendingOrder, shippingZones] = await Promise.all([
      this.prisma.cart.findUnique({
        where: { userId },
        include: {
          items: {
            orderBy: [{ createdAt: "desc" }, { variantId: "asc" }],
          },
        },
      }),
      this.prisma.order.findFirst({
        where: { userId, orderStatus: "PENDING_PAYMENT" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: ORDER_INCLUDE,
      }),
      loadActiveShippingZones(this.prisma),
    ]);

    const cartLines: CartLineInput[] = (cart?.items ?? []).map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      addedAt: item.createdAt,
    }));

    const catalog = await loadCatalogSnapshots(
      this.prisma,
      cartLines.map((l) => l.productId),
      cartLines.map((l) => l.variantId),
    );

    return {
      cartId: cart?.id ?? null,
      cartUpdatedAt: cart?.updatedAt ?? null,
      cartLines,
      catalog,
      activePendingOrder: pendingOrder ? mapOrder(pendingOrder) : null,
      shippingZones,
    };
  }

  /**
   * Conditionally lowers cart item quantities discovered during a checkout read
   * without bumping `carts.updated_at`. Acquires `carts FOR UPDATE` (matching
   * the `carts` -> `orders` -> `product_variants` lock order) and skips any
   * stale write when `carts.updated_at` or the line's original quantity changed.
   */
  async lowerCartItemQuantitiesSilently(
    cartId: string,
    expectedCartUpdatedAt: Date | null,
    updates: readonly LoweredCartItemUpdate[],
  ): Promise<void> {
    if (updates.length === 0) {
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ updatedAt: Date }>>`
        SELECT "updated_at" AS "updatedAt"
        FROM "carts"
        WHERE "id" = ${cartId}
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (!locked) {
        return;
      }
      if (
        expectedCartUpdatedAt !== null &&
        locked.updatedAt.getTime() !== expectedCartUpdatedAt.getTime()
      ) {
        return;
      }
      for (const update of updates) {
        await tx.$executeRaw`
          UPDATE "cart_items"
          SET "quantity" = ${update.quantity}
          WHERE "cart_id" = ${cartId}
            AND "variant_id" = ${update.variantId}
            AND "quantity" = ${update.previousQuantity}
            AND "quantity" > ${update.quantity}
        `;
      }
    });
  }

  async findPendingOrderByUserId(userId: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findFirst({
      where: { userId, orderStatus: "PENDING_PAYMENT" },
      orderBy: [{ createdAt: "desc" }],
      include: ORDER_INCLUDE,
    });
    return row ? mapOrder(row) : null;
  }

  async findOrderByNumber(orderNumber: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: ORDER_INCLUDE_WITH_EVENTS,
    });
    return row ? mapOrder(row) : null;
  }

  async findOrderById(orderId: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    return row ? mapOrder(row) : null;
  }

  async findOrderByIdWithEvents(orderId: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE_WITH_EVENTS,
    });
    return row ? mapOrder(row) : null;
  }

  async findOrderByNumberWithoutEvents(
    orderNumber: string,
  ): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: ORDER_INCLUDE,
    });
    return row ? mapOrder(row) : null;
  }

  async listRecentOrdersByUser(
    userId: string,
    limit: number,
  ): Promise<OrderSummaryRecord[]> {
    const rows = await this.prisma.order.findMany({
      where: {
        userId,
        OR: [{ cancelReason: null }, { cancelReason: { not: "REPLACED" } }],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      select: {
        orderNumber: true,
        orderStatus: true,
        paymentStatus: true,
        currency: true,
        totalAmount: true,
        createdAt: true,
        estimatedDeliveryMin: true,
        estimatedDeliveryMax: true,
        items: {
          select: { quantity: true },
        },
      },
    });
    return rows.map((row) => ({
      orderNumber: row.orderNumber,
      orderStatus: row.orderStatus,
      paymentStatus: row.paymentStatus,
      currency: row.currency,
      totalAmount: row.totalAmount.toNumber(),
      itemCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
      createdAt: row.createdAt,
      estimatedDeliveryMin: row.estimatedDeliveryMin,
      estimatedDeliveryMax: row.estimatedDeliveryMax,
    }));
  }

  async findOrderByProviderReferenceOrId(
    providerReference: string,
    fallbackOrderId: string | undefined,
  ): Promise<OrderRecord | null> {
    const payment = await this.prisma.payment.findUnique({
      where: { providerReference },
      select: { orderId: true },
    });
    const orderId = payment?.orderId ?? fallbackOrderId;
    if (!orderId) {
      return null;
    }
    return this.findOrderById(orderId);
  }

  async findOrderByRefundIdOrProviderReference(
    refundId: string,
    providerReference: string | null,
  ): Promise<{ order: OrderRecord; providerReference: string } | null> {
    let payment = await this.prisma.payment.findUnique({
      where: { refundId },
      select: { orderId: true, providerReference: true },
    });
    if (!payment && providerReference) {
      payment = await this.prisma.payment.findUnique({
        where: { providerReference },
        select: { orderId: true, providerReference: true },
      });
    }
    if (!payment) {
      return null;
    }
    const order = await this.findOrderById(payment.orderId);
    if (!order) {
      return null;
    }
    return {
      order,
      providerReference: payment.providerReference,
    };
  }

  async withLockedCustomerCart<T>(
    userId: string,
    now: Date,
    fn: (tx: LockedCustomerCartTx) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "carts" ("id", "user_id", "created_at", "updated_at")
        VALUES (${randomUUID()}, ${userId}, ${now}, ${now})
        ON CONFLICT ("user_id") DO NOTHING
      `;

      const lockedRows = await tx.$queryRaw<LockedCartRow[]>`
        SELECT "id", "updated_at" AS "updatedAt"
        FROM "carts"
        WHERE "user_id" = ${userId}
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (!locked) {
        throw new InvalidCheckoutSessionError();
      }

      const [cartItemRows, pendingOrderRow, shippingZones] = await Promise.all([
        tx.cartItem.findMany({
          where: { cartId: locked.id },
          orderBy: [{ createdAt: "desc" }, { variantId: "asc" }],
        }),
        tx.order.findFirst({
          where: { userId, orderStatus: "PENDING_PAYMENT" },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          include: ORDER_INCLUDE,
        }),
        loadActiveShippingZones(tx),
      ]);

      const cartLines: CartLineInput[] = cartItemRows.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        addedAt: item.createdAt,
      }));

      const catalog = await loadCatalogSnapshots(
        tx,
        cartLines.map((l) => l.productId),
        cartLines.map((l) => l.variantId),
      );

      const context: CheckoutCartContext = {
        cartId: locked.id,
        cartUpdatedAt: locked.updatedAt,
        cartLines,
        catalog,
        activePendingOrder: pendingOrderRow ? mapOrder(pendingOrderRow) : null,
        shippingZones,
      };

      const lockedTx: LockedCustomerCartTx = {
        context,
        createOrReplacePendingOrder: async ({ replaceOrder, newOrder }) => {
          if (replaceOrder) {
            const lockedReplaceRows = await tx.$queryRaw<
              Array<{ id: string; orderStatus: OrderRecord["orderStatus"] }>
            >`
              SELECT "id", "order_status" AS "orderStatus"
              FROM "orders"
              WHERE "id" = ${replaceOrder.id}
              FOR UPDATE
            `;
            const lockedReplace = lockedReplaceRows[0];
            if (
              !lockedReplace ||
              lockedReplace.orderStatus !== "PENDING_PAYMENT"
            ) {
              return { status: "REPLACE_CONFLICT" };
            }

            const activePayments = await tx.payment.findMany({
              where: {
                orderId: replaceOrder.id,
                status: { not: "CANCELLED" },
              },
              select: { providerReference: true },
            });
            const hasUncancelledIntent = activePayments.some(
              (payment) =>
                !replaceOrder.cancelledProviderReferences.includes(
                  payment.providerReference,
                ),
            );
            if (hasUncancelledIntent) {
              return { status: "NEEDS_STRIPE_CANCEL" };
            }

            const cancelledCount = await tx.$executeRaw`
              UPDATE "orders"
              SET "order_status" = 'CANCELLED',
                  "cancelled_at" = ${newOrder.now},
                  "cancel_reason" = 'REPLACED',
                  "updated_at" = ${newOrder.now}
              WHERE "id" = ${replaceOrder.id}
                AND "order_status" = 'PENDING_PAYMENT'
            `;
            if (cancelledCount !== 1) {
              return { status: "REPLACE_CONFLICT" };
            }

            await tx.payment.updateMany({
              where: {
                orderId: replaceOrder.id,
                status: { in: ["PENDING", "FAILED"] },
              },
              data: {
                status: "CANCELLED",
                updatedAt: newOrder.now,
              },
            });

            await tx.orderStatusEvent.create({
              data: {
                orderId: replaceOrder.id,
                status: "CANCELLED",
                note: ORDER_CANCEL_REASON_MESSAGES.REPLACED,
                createdAt: newOrder.now,
              },
            });
          }

          const deltas = computeSortedStockDeltas(
            replaceOrder?.items ?? [],
            newOrder.items.map((item) => ({
              variantId: item.variantId,
              quantity: item.quantity,
            })),
          );

          for (const { variantId, delta } of deltas) {
            if (delta > 0) {
              const affected = await tx.$executeRaw`
                UPDATE "product_variants"
                SET "stock_quantity" = "stock_quantity" - ${delta}, "updated_at" = ${newOrder.now}
                WHERE "id" = ${variantId} AND "stock_quantity" >= ${delta}
              `;
              if (affected !== 1) {
                throw new InsufficientStockRollbackError();
              }
            } else if (delta < 0) {
              const releaseQty = -delta;
              await tx.$executeRaw`
                UPDATE "product_variants"
                SET "stock_quantity" = "stock_quantity" + ${releaseQty}, "updated_at" = ${newOrder.now}
                WHERE "id" = ${variantId}
              `;
            }
          }

          const dhaka = getDhakaDateParts(newOrder.now);
          const counterRows = await tx.$queryRaw<CounterRow[]>`
            INSERT INTO "order_number_counters" ("day", "last_value")
            VALUES (${dhaka.isoDate}::date, 1)
            ON CONFLICT ("day")
            DO UPDATE SET "last_value" = "order_number_counters"."last_value" + 1
            RETURNING "last_value" AS "lastValue"
          `;
          const sequence = counterRows[0]?.lastValue ?? 1;
          const orderNumber = formatOrderNumber(newOrder.now, sequence);

          const addressJson =
            newOrder.shippingAddress as unknown as Prisma.InputJsonValue;

          const productIds = [
            ...new Set(newOrder.items.map((item) => item.productId)),
          ];
          const productSnapshots =
            productIds.length === 0
              ? []
              : await tx.product.findMany({
                  where: { id: { in: productIds } },
                  select: {
                    id: true,
                    slug: true,
                    images: {
                      orderBy: [
                        { isPrimary: "desc" },
                        { displayOrder: "asc" },
                        { id: "asc" },
                      ],
                      take: 1,
                      select: { imageUrl: true },
                    },
                  },
                });
          const snapshotByProductId = new Map(
            productSnapshots.map((product) => [
              product.id,
              {
                slug: product.slug,
                imageKey: product.images[0]?.imageUrl ?? null,
              },
            ]),
          );

          const created = await tx.order.create({
            data: {
              orderNumber,
              userId: newOrder.userId,
              currency: newOrder.currency,
              subtotalAmount: newOrder.subtotalAmount,
              shippingAmount: newOrder.shippingAmount,
              discountAmount: 0,
              totalAmount: newOrder.totalAmount,
              orderStatus: "PENDING_PAYMENT",
              paymentStatus: "UNPAID",
              paymentGateway: "STRIPE",
              shippingAddress: addressJson,
              billingAddress: addressJson,
              digitalOnly: false,
              notes: newOrder.notes,
              expiresAt: newOrder.expiresAt,
              checkoutFingerprint: newOrder.checkoutFingerprint,
              createdAt: newOrder.now,
              updatedAt: newOrder.now,
              items: {
                create: newOrder.items.map((item) => {
                  const snapshot = snapshotByProductId.get(item.productId);
                  return {
                    productId: item.productId,
                    variantId: item.variantId,
                    productTitle: item.productTitle,
                    productSlug: snapshot?.slug ?? null,
                    variantDescription: item.variantDescription,
                    imageKey: snapshot?.imageKey ?? null,
                    unitPrice: item.unitPrice,
                    quantity: item.quantity,
                    totalPrice: item.totalPrice,
                    isDigital: false,
                  };
                }),
              },
              statusEvents: {
                create: [
                  {
                    status: "PENDING_PAYMENT",
                    note: null,
                    createdAt: newOrder.now,
                  },
                ],
              },
            },
            include: ORDER_INCLUDE,
          });

          const result: CommitOrderTxResult = {
            status: "CREATED",
            order: mapOrder(created),
          };
          return result;
        },
      };

      return fn(lockedTx);
    });
  }

  async recordPaymentAttemptIfOrderPending(input: {
    orderId: string;
    providerReference: string;
    amount: number;
    currency: CurrencyCode;
    now: Date;
  }): Promise<RecordPaymentAttemptIfPendingResult> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedOrderRow[]>`
        SELECT
          "id",
          "order_number" AS "orderNumber",
          "user_id" AS "userId",
          "order_status" AS "orderStatus",
          "payment_status" AS "paymentStatus",
          "cancel_reason" AS "cancelReason"
        FROM "orders"
        WHERE "id" = ${input.orderId}
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      const isPending =
        locked !== undefined &&
        locked.orderStatus === "PENDING_PAYMENT" &&
        locked.paymentStatus === "UNPAID";

      if (isPending) {
        const existingActive = await tx.payment.findFirst({
          where: {
            orderId: input.orderId,
            providerReference: { not: input.providerReference },
            status: { not: "CANCELLED" },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: {
            providerReference: true,
            status: true,
          },
        });

        if (existingActive) {
          await tx.$executeRaw`
            INSERT INTO "payments" (
              "id",
              "order_id",
              "gateway",
              "provider_reference",
              "amount",
              "currency",
              "status",
              "created_at",
              "updated_at"
            )
            VALUES (
              ${randomUUID()},
              ${input.orderId},
              'STRIPE',
              ${input.providerReference},
              ${input.amount},
              ${input.currency}::currency_code,
              'CANCELLED',
              ${input.now},
              ${input.now}
            )
            ON CONFLICT ("provider_reference")
            DO UPDATE SET
              "status" = 'CANCELLED',
              "updated_at" = ${input.now}
            WHERE "payments"."status" IN ('PENDING', 'FAILED')
          `;

          const row = await tx.payment.findUniqueOrThrow({
            where: { providerReference: input.providerReference },
          });

          if (existingActive.status === "SUCCEEDED") {
            return {
              outcome: "ALREADY_CONFIRMED",
              orderNumber: locked.orderNumber,
              payment: mapPayment(row),
            };
          }

          return {
            outcome: "ACTIVE_ATTEMPT_EXISTS",
            payment: mapPayment(row),
            activeProviderReference: existingActive.providerReference,
          };
        }

        await tx.$executeRaw`
          INSERT INTO "payments" (
            "id",
            "order_id",
            "gateway",
            "provider_reference",
            "amount",
            "currency",
            "status",
            "created_at",
            "updated_at"
          )
          VALUES (
            ${randomUUID()},
            ${input.orderId},
            'STRIPE',
            ${input.providerReference},
            ${input.amount},
            ${input.currency}::currency_code,
            'PENDING',
            ${input.now},
            ${input.now}
          )
          ON CONFLICT ("provider_reference") DO NOTHING
        `;

        const row = await tx.payment.findUniqueOrThrow({
          where: { providerReference: input.providerReference },
        });
        const payment = mapPayment(row);
        if (row.status === "CANCELLED") {
          return { outcome: "PAYMENT_CANCELLED", payment };
        }
        if (row.status === "SUCCEEDED") {
          return {
            outcome: "ALREADY_CONFIRMED",
            orderNumber: locked.orderNumber,
            payment,
          };
        }
        return { outcome: "RECORDED", payment };
      }

      await tx.$executeRaw`
        INSERT INTO "payments" (
          "id",
          "order_id",
          "gateway",
          "provider_reference",
          "amount",
          "currency",
          "status",
          "created_at",
          "updated_at"
        )
        VALUES (
          ${randomUUID()},
          ${input.orderId},
          'STRIPE',
          ${input.providerReference},
          ${input.amount},
          ${input.currency}::currency_code,
          'CANCELLED',
          ${input.now},
          ${input.now}
        )
        ON CONFLICT ("provider_reference")
        DO UPDATE SET
          "status" = 'CANCELLED',
          "updated_at" = ${input.now}
        WHERE "payments"."status" IN ('PENDING', 'FAILED')
      `;

      const row = await tx.payment.findUniqueOrThrow({
        where: { providerReference: input.providerReference },
      });

      if (
        locked &&
        (locked.orderStatus === "CONFIRMED" || locked.paymentStatus === "PAID")
      ) {
        return {
          outcome: "ALREADY_CONFIRMED",
          orderNumber: locked.orderNumber,
          payment: mapPayment(row),
        };
      }

      return {
        outcome: "ORDER_NOT_PENDING",
        cancelReason: locked?.cancelReason ?? null,
        payment: mapPayment(row),
      };
    });
  }

  async markOrderAndPaymentReused(input: {
    orderId: string;
    paymentId: string;
    expiresAt: Date;
    notes: string | null;
    now: Date;
    staleFailureFingerprint: string | null;
  }): Promise<ReusePendingOrderResult> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedOrderRow[]>`
        SELECT
          "id",
          "order_number" AS "orderNumber",
          "user_id" AS "userId",
          "order_status" AS "orderStatus",
          "payment_status" AS "paymentStatus",
          "cancel_reason" AS "cancelReason"
        FROM "orders"
        WHERE "id" = ${input.orderId}
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        return { outcome: "CANCELLED", cancelReason: null };
      }

      if (
        locked.orderStatus === "CONFIRMED" ||
        locked.paymentStatus === "PAID"
      ) {
        return {
          outcome: "ALREADY_CONFIRMED",
          orderNumber: locked.orderNumber,
        };
      }

      if (
        locked.orderStatus !== "PENDING_PAYMENT" ||
        locked.paymentStatus !== "UNPAID"
      ) {
        return { outcome: "CANCELLED", cancelReason: locked.cancelReason };
      }

      const stripeEventSecond = truncateToStripeSecond(input.now);
      const paymentUpdated = await tx.$executeRaw`
        UPDATE "payments"
        SET "status" = 'PENDING',
            "failure_code" = NULL,
            "failure_message" = NULL,
            "last_stripe_event_created_at" = ${stripeEventSecond},
            "failure_fingerprint" = ${input.staleFailureFingerprint},
            "updated_at" = ${input.now}
        WHERE "id" = ${input.paymentId}
          AND "order_id" = ${input.orderId}
          AND "status" IN ('PENDING', 'FAILED')
      `;

      if (paymentUpdated !== 1) {
        const payment = await tx.payment.findUnique({
          where: { id: input.paymentId },
          select: { status: true },
        });
        if (payment?.status === "SUCCEEDED") {
          return {
            outcome: "ALREADY_CONFIRMED",
            orderNumber: locked.orderNumber,
          };
        }
        return { outcome: "CANCELLED", cancelReason: locked.cancelReason };
      }

      await tx.$executeRaw`
        UPDATE "orders"
        SET "expires_at" = ${input.expiresAt},
            "notes" = ${input.notes},
            "updated_at" = ${input.now}
        WHERE "id" = ${input.orderId}
          AND "order_status" = 'PENDING_PAYMENT'
          AND "payment_status" = 'UNPAID'
      `;

      return { outcome: "REUSED" };
    });
  }

  async markPaymentCancelled(paymentId: string): Promise<void> {
    await this.prisma.payment.updateMany({
      where: {
        id: paymentId,
        status: { in: ["PENDING", "FAILED"] },
      },
      data: {
        status: "CANCELLED",
      },
    });
  }

  async recordPaymentFailure(input: {
    providerReference: string;
    failureCode: string | null;
    failureMessage: string;
    eventCreatedAt: Date;
    failureFingerprint: string | null;
    now: Date;
  }): Promise<boolean> {
    const truncatedMessage = input.failureMessage.slice(0, 500);
    const truncatedCode = input.failureCode
      ? input.failureCode.slice(0, 100)
      : null;
    const eventSecond = truncateToStripeSecond(input.eventCreatedAt);
    // The retry stamp is written from the API server clock while the event time
    // comes from Stripe; allow a minute of drift so a fresh decline is not
    // dropped as stale when the server clock runs ahead of Stripe's.
    const eventSecondWithTolerance = new Date(
      eventSecond.getTime() + PAYMENT_FAILURE_CLOCK_TOLERANCE_MS,
    );
    const affected = await this.prisma.$executeRaw`
      UPDATE "payments"
      SET "status" = 'FAILED',
          "failure_code" = ${truncatedCode},
          "failure_message" = ${truncatedMessage},
          "last_stripe_event_created_at" = ${eventSecond},
          "failure_fingerprint" = ${input.failureFingerprint},
          "updated_at" = ${input.now}
      WHERE "provider_reference" = ${input.providerReference}
        AND "status" IN ('PENDING', 'FAILED')
        AND (
          "last_stripe_event_created_at" IS NULL
          OR date_trunc('second', "last_stripe_event_created_at") <= ${eventSecondWithTolerance}
        )
        AND NOT (
          "status" = 'PENDING'
          AND "failure_fingerprint" IS NOT NULL
          AND ${input.failureFingerprint}::text IS NOT NULL
          AND "failure_fingerprint" = ${input.failureFingerprint}::text
          AND "last_stripe_event_created_at" IS NOT NULL
          AND date_trunc('second', "last_stripe_event_created_at") >= ${eventSecond}
        )
    `;
    return affected > 0;
  }

  async cancelPendingOrderAndReleaseStock(input: {
    orderId: string;
    reason: OrderCancelReason;
    now: Date;
    skipLocked?: boolean;
    expectedProviderReference?: string;
    onlyIfNoPaymentAttempts?: boolean;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = input.skipLocked
        ? await tx.$queryRaw<LockedOrderRow[]>`
            SELECT
              "id",
              "order_number" AS "orderNumber",
              "user_id" AS "userId",
              "order_status" AS "orderStatus",
              "payment_status" AS "paymentStatus",
              "cancel_reason" AS "cancelReason",
              "expires_at" AS "expiresAt"
            FROM "orders"
            WHERE "id" = ${input.orderId}
            FOR UPDATE SKIP LOCKED
          `
        : await tx.$queryRaw<LockedOrderRow[]>`
            SELECT
              "id",
              "order_number" AS "orderNumber",
              "user_id" AS "userId",
              "order_status" AS "orderStatus",
              "payment_status" AS "paymentStatus",
              "cancel_reason" AS "cancelReason",
              "expires_at" AS "expiresAt"
            FROM "orders"
            WHERE "id" = ${input.orderId}
            FOR UPDATE
          `;

      const row = lockedRows[0];
      if (!row || row.orderStatus !== "PENDING_PAYMENT") {
        return false;
      }

      if (input.onlyIfNoPaymentAttempts) {
        const attemptCount = await tx.payment.count({
          where: { orderId: input.orderId },
        });
        if (attemptCount > 0) {
          return false;
        }
      }

      if (input.expectedProviderReference) {
        const attempts = await tx.payment.findMany({
          where: { orderId: input.orderId },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { providerReference: true, status: true },
        });
        const latestActiveAttempt = [...attempts]
          .reverse()
          .find((attempt) => attempt.status !== "CANCELLED");
        const activeAttempt = latestActiveAttempt ?? attempts.at(-1);
        if (
          activeAttempt &&
          activeAttempt.providerReference !== input.expectedProviderReference
        ) {
          await tx.payment.updateMany({
            where: {
              orderId: input.orderId,
              providerReference: input.expectedProviderReference,
              status: { in: ["PENDING", "FAILED"] },
            },
            data: {
              status: "CANCELLED",
              updatedAt: input.now,
            },
          });
          return false;
        }
      }

      if (
        input.reason === "EXPIRED" &&
        (row.expiresAt === null ||
          row.expiresAt === undefined ||
          row.expiresAt.getTime() > input.now.getTime())
      ) {
        return false;
      }

      const orderItems = await tx.orderItem.findMany({
        where: { orderId: input.orderId },
        select: { variantId: true, quantity: true },
      });

      const updated =
        input.reason === "EXPIRED"
          ? await tx.$executeRaw`
              UPDATE "orders"
              SET "order_status" = 'CANCELLED',
                  "cancelled_at" = ${input.now},
                  "cancel_reason" = ${input.reason}::order_cancel_reason,
                  "updated_at" = ${input.now}
              WHERE "id" = ${input.orderId}
                AND "order_status" = 'PENDING_PAYMENT'
                AND "expires_at" IS NOT NULL
                AND "expires_at" <= ${input.now}
            `
          : await tx.$executeRaw`
              UPDATE "orders"
              SET "order_status" = 'CANCELLED',
                  "cancelled_at" = ${input.now},
                  "cancel_reason" = ${input.reason}::order_cancel_reason,
                  "updated_at" = ${input.now}
              WHERE "id" = ${input.orderId}
                AND "order_status" = 'PENDING_PAYMENT'
            `;
      if (updated !== 1) {
        return false;
      }

      await tx.orderStatusEvent.create({
        data: {
          orderId: input.orderId,
          status: "CANCELLED",
          note: ORDER_CANCEL_REASON_MESSAGES[input.reason],
          createdAt: input.now,
        },
      });

      await tx.payment.updateMany({
        where: {
          orderId: input.orderId,
          status: { in: ["PENDING", "FAILED"] },
        },
        data: {
          status: "CANCELLED",
          updatedAt: input.now,
        },
      });

      const sortedItems = sortVariantQuantities(
        orderItems
          .filter(
            (item): item is { variantId: string; quantity: number } =>
              item.variantId !== null,
          )
          .map((item) => ({
            variantId: item.variantId,
            quantity: item.quantity,
          })),
      );

      for (const { variantId, quantity } of sortedItems) {
        await tx.$executeRaw`
          UPDATE "product_variants"
          SET "stock_quantity" = "stock_quantity" + ${quantity}, "updated_at" = ${input.now}
          WHERE "id" = ${variantId}
        `;
      }

      return true;
    });
  }

  async cancelPendingOrderForPaymentMismatch(input: {
    orderId: string;
    providerReference: string;
    failureMessage: string;
    now: Date;
    skipLocked?: boolean;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = input.skipLocked
        ? await tx.$queryRaw<LockedOrderRow[]>`
            SELECT
              "id",
              "order_number" AS "orderNumber",
              "user_id" AS "userId",
              "order_status" AS "orderStatus",
              "payment_status" AS "paymentStatus",
              "cancel_reason" AS "cancelReason",
              "expires_at" AS "expiresAt"
            FROM "orders"
            WHERE "id" = ${input.orderId}
            FOR UPDATE SKIP LOCKED
          `
        : await tx.$queryRaw<LockedOrderRow[]>`
            SELECT
              "id",
              "order_number" AS "orderNumber",
              "user_id" AS "userId",
              "order_status" AS "orderStatus",
              "payment_status" AS "paymentStatus",
              "cancel_reason" AS "cancelReason",
              "expires_at" AS "expiresAt"
            FROM "orders"
            WHERE "id" = ${input.orderId}
            FOR UPDATE
          `;

      const row = lockedRows[0];
      if (!row || row.orderStatus !== "PENDING_PAYMENT") {
        return false;
      }

      const attempts = await tx.payment.findMany({
        where: { orderId: input.orderId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { providerReference: true, status: true },
      });
      const latestActiveAttempt = [...attempts]
        .reverse()
        .find((attempt) => attempt.status !== "CANCELLED");
      const activeAttempt = latestActiveAttempt ?? attempts.at(-1);
      if (
        activeAttempt &&
        activeAttempt.providerReference !== input.providerReference
      ) {
        await tx.payment.updateMany({
          where: {
            orderId: input.orderId,
            providerReference: input.providerReference,
            status: { not: "SUCCEEDED" },
          },
          data: {
            status: "CANCELLED",
            failureCode: "PAYMENT_MISMATCH",
            failureMessage: input.failureMessage.slice(0, 500),
            updatedAt: input.now,
          },
        });
        return false;
      }

      if (
        row.expiresAt === null ||
        row.expiresAt === undefined ||
        row.expiresAt.getTime() > input.now.getTime()
      ) {
        return false;
      }

      const orderItems = await tx.orderItem.findMany({
        where: { orderId: input.orderId },
        select: { variantId: true, quantity: true },
      });

      const updated = await tx.$executeRaw`
        UPDATE "orders"
        SET "order_status" = 'CANCELLED',
            "payment_status" = 'FAILED',
            "cancelled_at" = ${input.now},
            "cancel_reason" = 'PAYMENT_MISMATCH'::order_cancel_reason,
            "updated_at" = ${input.now}
        WHERE "id" = ${input.orderId}
          AND "order_status" = 'PENDING_PAYMENT'
          AND "expires_at" IS NOT NULL
          AND "expires_at" <= ${input.now}
      `;
      if (updated !== 1) {
        return false;
      }

      await tx.orderStatusEvent.create({
        data: {
          orderId: input.orderId,
          status: "CANCELLED",
          note: ORDER_CANCEL_REASON_MESSAGES.PAYMENT_MISMATCH,
          createdAt: input.now,
        },
      });

      await tx.payment.updateMany({
        where: {
          orderId: input.orderId,
          providerReference: input.providerReference,
        },
        data: {
          status: "FAILED",
          failureCode: "PAYMENT_MISMATCH",
          failureMessage: input.failureMessage.slice(0, 500),
          updatedAt: input.now,
        },
      });

      await tx.payment.updateMany({
        where: {
          orderId: input.orderId,
          providerReference: { not: input.providerReference },
          status: { in: ["PENDING", "FAILED"] },
        },
        data: {
          status: "CANCELLED",
          updatedAt: input.now,
        },
      });

      const sortedItems = sortVariantQuantities(
        orderItems
          .filter(
            (item): item is { variantId: string; quantity: number } =>
              item.variantId !== null,
          )
          .map((item) => ({
            variantId: item.variantId,
            quantity: item.quantity,
          })),
      );

      for (const { variantId, quantity } of sortedItems) {
        await tx.$executeRaw`
          UPDATE "product_variants"
          SET "stock_quantity" = "stock_quantity" + ${quantity}, "updated_at" = ${input.now}
          WHERE "id" = ${variantId}
        `;
      }

      return true;
    });
  }

  async deferPendingOrderExpiry(
    orderId: string,
    nextExpiresAt: Date,
    now: Date,
  ): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "orders"
      SET "expires_at" = ${nextExpiresAt},
          "updated_at" = ${now}
      WHERE "id" = ${orderId}
        AND "order_status" = 'PENDING_PAYMENT'
        AND ("expires_at" IS NULL OR "expires_at" < ${nextExpiresAt})
    `;
  }

  async recordExpiryAttemptFailure(orderId: string, now: Date): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "orders"
      SET "updated_at" = ${now}
      WHERE "id" = ${orderId}
        AND "order_status" = 'PENDING_PAYMENT'
    `;
  }

  async confirmOrderPayment(input: {
    orderId: string;
    providerReference: string;
    now: Date;
  }): Promise<ConfirmPaymentTxResult> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedOrderRow[]>`
        SELECT
          "id",
          "order_number" AS "orderNumber",
          "user_id" AS "userId",
          "order_status" AS "orderStatus",
          "payment_status" AS "paymentStatus",
          "cancel_reason" AS "cancelReason"
        FROM "orders"
        WHERE "id" = ${input.orderId}
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new Error(`Order ${input.orderId} not found during confirm`);
      }

      const existingSucceeded = await tx.payment.findFirst({
        where: {
          orderId: input.orderId,
          status: "SUCCEEDED",
        },
        select: { id: true },
      });

      const action = classifyPaymentSuccess(
        locked.orderStatus,
        locked.paymentStatus,
        locked.cancelReason,
        existingSucceeded !== null,
      );

      if (action === "NOOP") {
        const existing = await tx.order.findUniqueOrThrow({
          where: { id: input.orderId },
          include: ORDER_INCLUDE,
        });
        return { outcome: "NOOP", order: mapOrder(existing) };
      }

      const currentOrder = await tx.order.findUniqueOrThrow({
        where: { id: input.orderId },
        include: ORDER_INCLUDE,
      });

      if (action === "REFUND_REPLACED" || action === "RESUME_REFUND") {
        await claimSucceededPaymentAttempt(tx, {
          orderId: input.orderId,
          providerReference: input.providerReference,
          amount: currentOrder.totalAmount.toNumber(),
          currency: currentOrder.currency,
          now: input.now,
        });
        const claimedOrder = await tx.order.findUniqueOrThrow({
          where: { id: input.orderId },
          include: ORDER_INCLUDE,
        });
        return {
          outcome: "NEEDS_REFUND",
          order: mapOrder(claimedOrder),
          reason:
            locked.cancelReason === "REPLACED"
              ? "REPLACED"
              : "STOCK_UNAVAILABLE",
        };
      }

      const sortedVariants = sortVariantQuantities(
        currentOrder.items
          .filter(
            (item): item is typeof item & { variantId: string } =>
              item.variantId !== null,
          )
          .map((item) => ({
            variantId: item.variantId,
            quantity: item.quantity,
          })),
      );

      const lateReReserved = action === "RE_RESERVE_AND_CONFIRM";
      if (lateReReserved) {
        // Lock and inspect all variants in sorted variantId order BEFORE mutating
        // so a stock shortfall never rolls back the order lock before claiming the refund.
        let allStockAvailable = true;
        for (const { variantId, quantity } of sortedVariants) {
          const variantRows = await tx.$queryRaw<LockedVariantStockRow[]>`
            SELECT
              "id",
              "stock_quantity" AS "stockQuantity"
            FROM "product_variants"
            WHERE "id" = ${variantId}
            FOR UPDATE
          `;
          const variant = variantRows[0];
          if (!variant || variant.stockQuantity < quantity) {
            allStockAvailable = false;
            break;
          }
        }

        if (!allStockAvailable) {
          await claimSucceededPaymentAttempt(tx, {
            orderId: input.orderId,
            providerReference: input.providerReference,
            amount: currentOrder.totalAmount.toNumber(),
            currency: currentOrder.currency,
            now: input.now,
          });
          const claimedOrder = await tx.order.findUniqueOrThrow({
            where: { id: input.orderId },
            include: ORDER_INCLUDE,
          });
          return {
            outcome: "NEEDS_REFUND",
            order: mapOrder(claimedOrder),
            reason: "STOCK_UNAVAILABLE",
          };
        }

        for (const { variantId, quantity } of sortedVariants) {
          await tx.$executeRaw`
            UPDATE "product_variants"
            SET "stock_quantity" = "stock_quantity" - ${quantity}, "updated_at" = ${input.now}
            WHERE "id" = ${variantId} AND "stock_quantity" >= ${quantity}
          `;
        }
      }

      const parsedShippingAddress = orderAddressSchema.safeParse(
        currentOrder.shippingAddress,
      );
      const shippingPolicy = await tx.storeSettings.findUnique({
        where: { key: "shipping_policy" },
        select: { value: true },
      });
      const deliveryWindow =
        currentOrder.estimatedDeliveryMin !== null &&
        currentOrder.estimatedDeliveryMax !== null
          ? {
              estimatedDeliveryMin: currentOrder.estimatedDeliveryMin,
              estimatedDeliveryMax: currentOrder.estimatedDeliveryMax,
            }
          : computeEstimatedDeliveryWindow({
              paidAt: input.now,
              digitalOnly: currentOrder.digitalOnly,
              shippingAddress: parsedShippingAddress.success
                ? parsedShippingAddress.data
                : null,
              items: currentOrder.items.map((item) => ({
                product: item.product,
                isDigital: item.isDigital,
              })),
              shippingPolicy: shippingPolicy?.value,
              onPolicyFallback: () => {
                this.logger.warn("checkout.shipping_policy_invalid", {
                  orderNumber: locked.orderNumber,
                  fallback: "default_delivery_policy",
                });
              },
            });

      await tx.order.update({
        where: { id: input.orderId },
        data: {
          orderStatus: "CONFIRMED",
          paymentStatus: "PAID",
          paidAt: input.now,
          estimatedDeliveryMin: deliveryWindow?.estimatedDeliveryMin ?? null,
          estimatedDeliveryMax: deliveryWindow?.estimatedDeliveryMax ?? null,
          transactionId: input.providerReference,
          cancelledAt: null,
          cancelReason: null,
          updatedAt: input.now,
        },
      });

      await tx.orderStatusEvent.create({
        data: {
          orderId: input.orderId,
          status: "CONFIRMED",
          note: null,
          createdAt: input.now,
        },
      });

      await claimSucceededPaymentAttempt(tx, {
        orderId: input.orderId,
        providerReference: input.providerReference,
        amount: currentOrder.totalAmount.toNumber(),
        currency: currentOrder.currency,
        now: input.now,
      });

      await deletePurchasedCartItemsUnlocked(
        tx,
        locked.userId,
        sortedVariants.map((item) => item.variantId),
      );

      const confirmedOrder = await tx.order.findUniqueOrThrow({
        where: { id: input.orderId },
        include: ORDER_INCLUDE,
      });

      return {
        outcome: "CONFIRMED",
        order: mapOrder(confirmedOrder),
        lateReReserved,
      };
    });
  }

  async recordLateSuccessRefundState(input: {
    orderId: string;
    providerReference: string;
    refundId: string;
    refundStatus: PaymentRefundStatus;
    refundFailureReason: string | null;
    now: Date;
  }): Promise<{ applied: boolean; order: OrderRecord }> {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedOrderRow[]>`
        SELECT
          "id",
          "order_number" AS "orderNumber",
          "user_id" AS "userId",
          "order_status" AS "orderStatus",
          "payment_status" AS "paymentStatus",
          "cancel_reason" AS "cancelReason"
        FROM "orders"
        WHERE "id" = ${input.orderId}
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new Error(
          `Order ${input.orderId} not found during refund update`,
        );
      }

      if (
        locked.orderStatus !== "CANCELLED" ||
        locked.paymentStatus === "PAID"
      ) {
        const existingOrder = await tx.order.findUniqueOrThrow({
          where: { id: input.orderId },
          include: ORDER_INCLUDE,
        });
        return { applied: false, order: mapOrder(existingOrder) };
      }

      const paymentRow = await tx.payment.findFirst({
        where: {
          orderId: input.orderId,
          providerReference: input.providerReference,
        },
        select: {
          id: true,
          status: true,
          refundId: true,
          refundStatus: true,
        },
      });

      if (
        !paymentRow ||
        paymentRow.status !== "SUCCEEDED" ||
        (paymentRow.refundId !== null && paymentRow.refundId !== input.refundId)
      ) {
        const existingOrder = await tx.order.findUniqueOrThrow({
          where: { id: input.orderId },
          include: ORDER_INCLUDE,
        });
        return { applied: false, order: mapOrder(existingOrder) };
      }

      const currentStatusForRefund =
        paymentRow.refundId === input.refundId ? paymentRow.refundStatus : null;

      if (
        !canTransitionRefundStatus(currentStatusForRefund, input.refundStatus)
      ) {
        const existingOrder = await tx.order.findUniqueOrThrow({
          where: { id: input.orderId },
          include: ORDER_INCLUDE,
        });
        return { applied: false, order: mapOrder(existingOrder) };
      }

      const failureReason =
        input.refundStatus === "FAILED" || input.refundStatus === "CANCELED"
          ? (input.refundFailureReason?.slice(0, 255) ?? null)
          : null;

      await tx.payment.update({
        where: { id: paymentRow.id },
        data: {
          status: "SUCCEEDED",
          failureCode: null,
          failureMessage: null,
          refundId: input.refundId,
          refundStatus: input.refundStatus,
          refundFailureReason: failureReason,
          updatedAt: input.now,
        },
      });

      if (input.refundStatus === "SUCCEEDED") {
        await tx.$executeRaw`
          UPDATE "orders"
          SET "payment_status" = 'REFUNDED',
              "updated_at" = ${input.now}
          WHERE "id" = ${input.orderId}
            AND "order_status" = 'CANCELLED'
            AND "payment_status" <> 'PAID'
        `;
      } else if (
        (input.refundStatus === "FAILED" ||
          input.refundStatus === "CANCELED") &&
        locked.paymentStatus === "REFUNDED"
      ) {
        await tx.$executeRaw`
          UPDATE "orders"
          SET "payment_status" = 'UNPAID',
              "updated_at" = ${input.now}
          WHERE "id" = ${input.orderId}
            AND "order_status" = 'CANCELLED'
            AND "payment_status" = 'REFUNDED'
        `;
      }

      const updatedOrder = await tx.order.findUniqueOrThrow({
        where: { id: input.orderId },
        include: ORDER_INCLUDE,
      });
      return { applied: true, order: mapOrder(updatedOrder) };
    });
  }

  async findExpiredPendingOrderIds(
    now: Date,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.prisma.order.findMany({
      where: {
        orderStatus: "PENDING_PAYMENT",
        expiresAt: { lt: now },
      },
      orderBy: [{ updatedAt: "asc" }, { expiresAt: "asc" }, { id: "asc" }],
      take: limit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async claimWebhookEvent(input: {
    eventId: string;
    type: string;
    now: Date;
  }): Promise<WebhookEventClaimResult> {
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO "webhook_events" (
        "id",
        "provider",
        "event_id",
        "type",
        "received_at"
      )
      VALUES (
        ${randomUUID()},
        'STRIPE',
        ${input.eventId},
        ${input.type},
        ${input.now}
      )
      ON CONFLICT ("provider", "event_id") DO NOTHING
    `;

    const record = await this.prisma.webhookEvent.findUniqueOrThrow({
      where: {
        provider_eventId: {
          provider: "STRIPE",
          eventId: input.eventId,
        },
      },
      select: { id: true, processedAt: true, receivedAt: true },
    });

    if (record.processedAt !== null) {
      return { status: "ALREADY_PROCESSED" };
    }
    if (inserted === 1) {
      return { status: "CLAIMED", id: record.id };
    }
    if (
      input.now.getTime() - record.receivedAt.getTime() <
      WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS
    ) {
      return { status: "IN_PROGRESS" };
    }
    return { status: "RETRY_UNPROCESSED", id: record.id };
  }

  async markWebhookEventProcessed(
    eventRecordId: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.webhookEvent.update({
      where: { id: eventRecordId },
      data: { processedAt: now },
    });
  }
}
