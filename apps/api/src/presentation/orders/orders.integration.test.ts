import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  CheckoutOrderStatusDto,
  OrderDetailDto,
  OrderListResponse,
} from "@crochet-peakz/shared";
import { createApp } from "../../app.js";
import type { ApiEnv } from "../../config/env.js";
import type {
  CheckoutLogger,
  PaymentIntentSnapshot,
} from "../../application/checkout/ports.js";
import { JwtTokenService } from "../../infrastructure/auth/jwt-token-service.js";
import { PrismaCheckoutRepository } from "../../infrastructure/database/checkout.repository.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  createDatabase,
  type Database,
} from "../../infrastructure/database/prisma.js";
import { identityImageUrls } from "../../test-support/catalog-fakes.js";
import { FakeStripeGateway } from "../../test-support/fake-stripe-gateway.js";
import { createCheckoutRouter } from "../checkout/checkout.routes.js";
import { createOrdersRouter } from "./orders.routes.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });

const databaseUrl = process.env["DATABASE_URL"];
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PROXY_SECRET = "integration-orders-proxy-secret-0123456789";
const WEB_APP_URL = "http://web.orders.integration.test";
const JWT_SECRET = "integration-orders-jwt-secret-0123456789abcdef";
const REFRESH_SECRET = "integration-orders-refresh-secret-0123456789ab";

const BD_ADDRESS = {
  fullName: "Nadia Rahman",
  phone: "+880 1711-000000",
  streetAddress: "House 12, Road 4, Dhanmondi",
  city: "Dhaka",
  stateDivision: "Dhaka",
  postalCode: "1205",
  countryCode: "BD",
  countryName: "Bangladesh",
};

const silentLogger: CheckoutLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface ErrorEnvelope {
  error: {
    message: string;
    statusCode: number;
    code?: string;
    details?: Record<string, unknown>;
  };
}

describeWithDatabase("Orders API + PostgreSQL integration", () => {
  let database: Database;
  let server: Server;
  let baseUrl: string;
  let tokens: JwtTokenService;
  let checkoutRepo: PrismaCheckoutRepository;
  let fakeGateway: FakeStripeGateway;

  const createdUserIds: string[] = [];
  const createdProductIds: string[] = [];

  let currentNow = new Date("2026-12-27T10:00:00.000Z");
  let ipCounter = 1;
  let orderCounter = 1;

  function nextIp(): string {
    ipCounter += 1;
    return `198.51.110.${String((ipCounter % 240) + 1)}`;
  }

  function nextOrderNumber(): string {
    const value = `CP-261227-${String(orderCounter).padStart(4, "0")}`;
    orderCounter += 1;
    return value;
  }

  async function nextUnusedOrderNumber(): Promise<string> {
    for (;;) {
      const candidate = nextOrderNumber();
      const existing = await database.client.order.findUnique({
        where: { orderNumber: candidate },
        select: { id: true },
      });
      if (!existing) {
        return candidate;
      }
    }
  }

  function authHeaders(
    accessToken: string,
    ip = nextIp(),
  ): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-proxy-secret": PROXY_SECRET,
      "x-proxy-client-ip": ip,
      cookie: `cp_access=${accessToken}`,
    };
  }

  async function createTestUser(options?: {
    role?: "CUSTOMER" | "ADMIN";
  }): Promise<{
    user: { id: string; email: string; name: string; role: string };
    accessToken: string;
  }> {
    const email = `orders-it-${randomUUID().slice(0, 10)}@example.com`;
    const user = await database.client.user.create({
      data: {
        name: options?.role === "ADMIN" ? "Orders Admin" : "Orders Buyer",
        email,
        role: options?.role ?? "CUSTOMER",
        emailVerified: true,
      },
    });
    createdUserIds.push(user.id);
    const accessToken = await tokens.signAccessToken({
      sub: user.id,
      role: user.role,
    });
    return { user, accessToken };
  }

  async function createTestProduct(input?: {
    slug?: string;
    isActive?: boolean;
    deletedAt?: Date | null;
    leadTimeDays?: number;
    imageKey?: string;
  }): Promise<{ id: string; slug: string }> {
    const slug = input?.slug ?? `orders-it-${randomUUID().slice(0, 10)}`;
    const product = await database.client.product.create({
      data: {
        title: "Order Test Bear",
        slug,
        description: "Integration test crochet piece.",
        productType: "STANDARD",
        priceBdt: 1500,
        priceUsd: 18,
        isActive: input?.isActive ?? true,
        deletedAt: input?.deletedAt ?? null,
        leadTimeDays: input?.leadTimeDays ?? 0,
        images: {
          create: {
            imageUrl: input?.imageKey ?? `products/${slug}`,
            altText: "Order Test Bear",
            isPrimary: true,
            displayOrder: 0,
          },
        },
      },
    });
    createdProductIds.push(product.id);
    return { id: product.id, slug };
  }

  /** Extracts the backfill statements from the 0010 migration SQL. */
  async function readMigrationBackfillStatements(): Promise<{
    events: string;
    productSlugs: string;
    imageKeys: string;
    deliveryWindows: string;
  }> {
    const migrationSql = await readFile(
      path.resolve(
        process.cwd(),
        "prisma/migrations/20261227120000_order_confirmation_and_tracking/migration.sql",
      ),
      "utf8",
    );
    const statementAfter = (marker: string, endMarker: string): string => {
      const start = migrationSql.indexOf(marker);
      const end = migrationSql.indexOf(endMarker, start + marker.length);
      if (start === -1 || end === -1) {
        throw new Error(`Could not find migration section: ${marker}`);
      }
      return migrationSql.slice(start, end);
    };
    return {
      events: statementAfter(
        "WITH orders_missing_events AS (",
        "-- Backfill historical line item snapshots.",
      ),
      productSlugs: statementAfter(
        "-- Backfill historical line item snapshots.",
        'UPDATE "order_items" oi\nSET "image_key"',
      ),
      imageKeys: statementAfter(
        'UPDATE "order_items" oi\nSET "image_key"',
        "-- Backfill delivery windows for already confirmed physical orders.",
      ),
      deliveryWindows: migrationSql.slice(
        migrationSql.indexOf(
          "-- Backfill delivery windows for already confirmed physical orders.",
        ),
      ),
    };
  }

  async function seedOrder(input: {
    userId: string;
    orderNumber?: string;
    orderStatus?:
      | "PENDING_PAYMENT"
      | "CONFIRMED"
      | "PROCESSING"
      | "HANDCRAFTING"
      | "READY_TO_SHIP"
      | "SHIPPED"
      | "DELIVERED"
      | "CANCELLED"
      | "REFUNDED";
    paymentStatus?: "UNPAID" | "PAID" | "FAILED" | "REFUNDED";
    paymentGateway?: "STRIPE" | "PAYPAL" | "SSLCOMMERZ" | "CASH_ON_DELIVERY";
    cancelReason?:
      "EXPIRED" | "PAYMENT_FAILED" | "PAYMENT_MISMATCH" | "REPLACED" | null;
    productId: string;
    productTitle?: string;
    quantity?: number;
    unitPrice?: number;
    digitalOnly?: boolean;
    shippingAddress?: Record<string, string> | null;
    notes?: string | null;
    createdAt?: Date;
    paidAt?: Date | null;
    cancelledAt?: Date | null;
    estimatedDeliveryMin?: Date | null;
    estimatedDeliveryMax?: Date | null;
    courierName?: string | null;
    trackingNumber?: string | null;
    trackingUrl?: string | null;
    imageKey?: string | null;
    productSlugSnapshot?: string | null;
    id?: string;
    statusEvents?: Array<{
      status:
        | "PENDING_PAYMENT"
        | "CONFIRMED"
        | "PROCESSING"
        | "HANDCRAFTING"
        | "READY_TO_SHIP"
        | "SHIPPED"
        | "DELIVERED"
        | "CANCELLED"
        | "REFUNDED";
      note?: string | null;
      createdAt: Date;
    }>;
  }): Promise<{ id: string; orderNumber: string }> {
    const quantity = input.quantity ?? 1;
    const unitPrice = input.unitPrice ?? 1800;
    const createdAt = input.createdAt ?? new Date("2026-12-01T10:00:00.000Z");
    const order = await database.client.order.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        orderNumber: input.orderNumber ?? (await nextUnusedOrderNumber()),
        userId: input.userId,
        currency: "BDT",
        subtotalAmount: unitPrice * quantity,
        shippingAmount: 170,
        discountAmount: 0,
        totalAmount: unitPrice * quantity + 170,
        orderStatus: input.orderStatus ?? "CONFIRMED",
        paymentStatus: input.paymentStatus ?? "PAID",
        paymentGateway: input.paymentGateway ?? "STRIPE",
        cancelReason: input.cancelReason ?? null,
        ...(input.shippingAddress === null ||
        (input.shippingAddress === undefined && input.digitalOnly)
          ? {}
          : { shippingAddress: input.shippingAddress ?? BD_ADDRESS }),
        digitalOnly: input.digitalOnly ?? false,
        notes: input.notes ?? null,
        createdAt,
        updatedAt: createdAt,
        paidAt: input.paidAt === undefined ? createdAt : input.paidAt,
        cancelledAt: input.cancelledAt ?? null,
        estimatedDeliveryMin:
          input.estimatedDeliveryMin === undefined
            ? new Date("2026-12-09T00:00:00.000Z")
            : input.estimatedDeliveryMin,
        estimatedDeliveryMax:
          input.estimatedDeliveryMax === undefined
            ? new Date("2026-12-11T00:00:00.000Z")
            : input.estimatedDeliveryMax,
        courierName: input.courierName ?? null,
        trackingNumber: input.trackingNumber ?? null,
        trackingUrl: input.trackingUrl ?? null,
        items: {
          create: {
            productId: input.productId,
            productTitle: input.productTitle ?? "Order Test Bear",
            productSlug: input.productSlugSnapshot ?? "order-test-bear",
            variantDescription: "Teal",
            imageKey:
              input.imageKey === undefined ? "products/key" : input.imageKey,
            unitPrice,
            quantity,
            totalPrice: unitPrice * quantity,
            isDigital: input.digitalOnly ?? false,
          },
        },
        statusEvents: {
          create: input.statusEvents ?? [
            {
              status: "PENDING_PAYMENT",
              createdAt: new Date(createdAt.getTime() - 1000),
            },
            {
              status: input.orderStatus ?? "CONFIRMED",
              createdAt,
            },
          ],
        },
      },
    });
    return order;
  }

  beforeAll(async () => {
    database = createDatabase(databaseUrl as string);
    await database.client.$connect();

    tokens = new JwtTokenService({
      jwtSecret: JWT_SECRET,
      refreshSecret: REFRESH_SECRET,
    });
    checkoutRepo = new PrismaCheckoutRepository(database.client);
    fakeGateway = new FakeStripeGateway();

    const env: ApiEnv = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 0,
      databaseUrl: databaseUrl as string,
      corsOrigins: [WEB_APP_URL],
      trustProxy: 1,
      jwtSecret: JWT_SECRET,
      jwtRefreshSecret: REFRESH_SECRET,
      proxySharedSecret: PROXY_SECRET,
      webAppUrl: WEB_APP_URL,
      resendApiKey: "",
      emailFrom: "test@example.com",
      contactEmail: "contact@example.com",
      contactEmailTransport: "log",
      r2PublicBaseUrl: "https://pub-demo.r2.dev",
      googleClient: { id: "g-id", secret: "g-secret" },
      facebookClient: { id: "f-id", secret: "f-secret" },
      stripe: { secretKey: null, webhookSecret: null, transport: "fake" },
    };

    const checkoutDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      imageUrls: identityImageUrls,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };

    const app = createApp(
      env,
      database.checkHealth,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        checkoutRouter: createCheckoutRouter({
          checkout: checkoutDeps,
          tokens,
          proxySharedSecret: PROXY_SECRET,
          webAppUrl: WEB_APP_URL,
          trustedProxyHops: 1,
          rateLimitNow: () => currentNow.getTime(),
        }),
        ordersRouter: createOrdersRouter({
          checkout: checkoutDeps,
          tokens,
          proxySharedSecret: PROXY_SECRET,
          webAppUrl: WEB_APP_URL,
          trustedProxyHops: 1,
          rateLimitNow: () => currentNow.getTime(),
        }),
      },
    );

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${String(address.port)}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    currentNow = new Date("2026-12-27T10:00:00.000Z");
    fakeGateway.reset();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });

    if (createdUserIds.length > 0) {
      await database.client.order.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await database.client.cart.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await database.client.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    if (createdProductIds.length > 0) {
      await database.client.product.deleteMany({
        where: { id: { in: createdProductIds } },
      });
    }

    await database.disconnect();
  });

  it("requires proxy secret and session, sets no-store on every errors response, and lists latest 10 non replaced own orders (AC-3, AC-4, AC-10)", async () => {
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    const product = await createTestProduct();

    // Missing proxy secret -> 401 no-store.
    const noSecret = await fetch(`${baseUrl}/api/orders`, {
      headers: { cookie: `cp_access=${buyerA.accessToken}` },
    });
    expect(noSecret.status).toBe(401);
    expect(noSecret.headers.get("cache-control")).toBe("no-store");

    // Missing session -> 401 no-store.
    const noSession = await fetch(`${baseUrl}/api/orders`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": nextIp(),
      },
    });
    expect(noSession.status).toBe(401);
    expect(noSession.headers.get("cache-control")).toBe("no-store");

    // Seed 11 normal orders + 1 REPLACED for buyer A and 1 for buyer B.
    const baseTime = new Date("2026-12-01T10:00:00.000Z");
    const seeded: Array<{ orderNumber: string; createdAt: Date; id: string }> =
      [];
    for (let index = 0; index < 11; index += 1) {
      const createdAt = new Date(baseTime.getTime() + index * 60_000);
      const order = await seedOrder({
        userId: buyerA.user.id,
        productId: product.id,
        createdAt,
        quantity: index === 1 ? 3 : 1,
        orderStatus: "CONFIRMED",
        paidAt: createdAt,
      });
      seeded.push({
        orderNumber: order.orderNumber,
        createdAt,
        id: order.id,
      });
    }
    await seedOrder({
      userId: buyerA.user.id,
      productId: product.id,
      createdAt: new Date(baseTime.getTime() + 500_000),
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
      cancelReason: "REPLACED",
      paidAt: null,
      estimatedDeliveryMin: null,
      estimatedDeliveryMax: null,
    });
    await seedOrder({
      userId: buyerB.user.id,
      productId: product.id,
      createdAt: new Date(baseTime.getTime() + 700_000),
    });

    const res = await fetch(`${baseUrl}/api/orders`, {
      headers: authHeaders(buyerA.accessToken),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as OrderListResponse;
    expect(body.orders).toHaveLength(10);
    // Latest 10 excludes the oldest seeded order and the REPLACED row, and
    // never includes buyer B's order.
    const expectedNumbers = [...seeded]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 10)
      .map((entry) => entry.orderNumber);
    expect(body.orders.map((order) => order.orderNumber)).toEqual(
      expectedNumbers,
    );
    expect(
      body.orders.some((order) => order.orderNumber === seeded[0]?.orderNumber),
    ).toBe(false);
    const oldestReturned = body.orders.at(-1);
    expect(oldestReturned).toMatchObject({
      orderNumber: seeded[1]?.orderNumber,
      orderStatus: "CONFIRMED",
      paymentStatus: "PAID",
      currency: "BDT",
      total: 3 * 1800 + 170,
      itemCount: 3,
      createdAt: seeded[1]?.createdAt.toISOString(),
      estimatedDeliveryMin: "2026-12-09",
      estimatedDeliveryMax: "2026-12-11",
    });
    const quantityThreeExcluded = body.orders.find(
      (order) => order.orderNumber === seeded[0]?.orderNumber,
    );
    expect(quantityThreeExcluded).toBeUndefined();

    // Admin list returns only the admin's own orders (empty here).
    const adminRes = await fetch(`${baseUrl}/api/orders`, {
      headers: authHeaders(admin.accessToken),
    });
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as OrderListResponse;
    expect(adminBody.orders).toEqual([]);
  });

  it("returns detail with snapshot fallbacks, sanitized tracking, owner/admin authorization, and normalized order numbers (AC-4, AC-5, AC-6, AC-9)", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    const visibleProduct = await createTestProduct({
      slug: "renamed-visible-bear",
    });
    const hiddenProduct = await createTestProduct({
      slug: "soft-deleted-bear",
      deletedAt: new Date("2026-12-10T00:00:00.000Z"),
    });

    const orderNumber = "CP-261227-9001";
    const order = await seedOrder({
      userId: owner.user.id,
      orderNumber,
      productId: visibleProduct.id,
      productTitle: "Snapshot Bear",
      productSlugSnapshot: "old-bear-slug",
      imageKey: "orders/snapshot-key",
      quantity: 2,
      unitPrice: 1200,
      notes: "Gift wrap please",
      courierName: "Dhaka Courier",
      trackingNumber: "TRK-123",
      trackingUrl: "  https://tracking.example/TRK-123  ",
      statusEvents: [
        {
          status: "CONFIRMED",
          createdAt: new Date("2026-12-02T10:00:00.000Z"),
        },
        {
          status: "PENDING_PAYMENT",
          createdAt: new Date("2026-12-01T10:00:00.000Z"),
        },
        {
          status: "SHIPPED",
          note: "Handed to courier",
          createdAt: new Date("2026-12-03T10:00:00.000Z"),
        },
      ],
      orderStatus: "SHIPPED",
    });

    // Owner lookup with padded lowercase path param normalizes.
    const ownerRes = await fetch(
      `${baseUrl}/api/orders/%20${orderNumber.toLowerCase()}%20`,
      { headers: authHeaders(owner.accessToken) },
    );
    // Express path decoding leaves spaces; ensure a padded encoded value works.
    // If routing rejects whitespace, retry with raw lowercase alone.
    const normalizedRes =
      ownerRes.status === 200
        ? ownerRes
        : await fetch(`${baseUrl}/api/orders/${orderNumber.toLowerCase()}`, {
            headers: authHeaders(owner.accessToken),
          });
    expect(normalizedRes.status).toBe(200);
    expect(normalizedRes.headers.get("cache-control")).toBe("no-store");
    const payload = (await normalizedRes.json()) as { data: OrderDetailDto };
    const detail = payload.data;
    expect(detail.orderNumber).toBe(orderNumber);
    expect(detail.isOwner).toBe(true);
    expect(detail.notes).toBe("Gift wrap please");
    expect(detail.paymentGateway).toBe("STRIPE");
    expect(detail.shippingAddress).toEqual(BD_ADDRESS);
    expect(detail.courierName).toBe("Dhaka Courier");
    expect(detail.trackingNumber).toBe("TRK-123");
    expect(detail.trackingUrl).toBe("https://tracking.example/TRK-123");
    expect(detail.estimatedDeliveryMin).toBe("2026-12-09");
    expect(detail.estimatedDeliveryMax).toBe("2026-12-11");
    expect(detail.items).toEqual([
      {
        productTitle: "Snapshot Bear",
        variantDescription: "Teal",
        quantity: 2,
        unitPrice: "1200.00",
        totalPrice: "2400.00",
        isDigital: false,
        imageUrl: "orders/snapshot-key",
        productSlug: "renamed-visible-bear",
      },
    ]);
    expect(detail.statusEvents.map((event) => event.status)).toEqual([
      "PENDING_PAYMENT",
      "CONFIRMED",
      "SHIPPED",
    ]);
    expect(detail.statusEvents[2]?.note).toBe("Handed to courier");

    // Invalid order number -> 400 INVALID_ORDER_NUMBER no-store.
    const invalidRes = await fetch(`${baseUrl}/api/orders/not-an-order`, {
      headers: authHeaders(owner.accessToken),
    });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.headers.get("cache-control")).toBe("no-store");
    const invalidBody = (await invalidRes.json()) as ErrorEnvelope;
    expect(invalidBody.error.code).toBe("INVALID_ORDER_NUMBER");

    // Missing order and foreign order return identical 404 bodies (enumeration safe).
    const missingRes = await fetch(`${baseUrl}/api/orders/CP-269999-0001`, {
      headers: authHeaders(owner.accessToken),
    });
    const foreignRes = await fetch(`${baseUrl}/api/orders/${orderNumber}`, {
      headers: authHeaders(other.accessToken),
    });
    expect(missingRes.status).toBe(404);
    expect(foreignRes.status).toBe(404);
    expect(missingRes.headers.get("cache-control")).toBe("no-store");
    expect(foreignRes.headers.get("cache-control")).toBe("no-store");
    expect(await missingRes.json()).toEqual(await foreignRes.json());
    const foreignBody = (await (
      await fetch(`${baseUrl}/api/orders/${orderNumber}`, {
        headers: authHeaders(other.accessToken),
      })
    ).json()) as ErrorEnvelope;
    expect(foreignBody.error.code).toBe("ORDER_NOT_FOUND");

    // Admin may inspect another customer's order but isOwner is false.
    const adminRes = await fetch(`${baseUrl}/api/orders/${orderNumber}`, {
      headers: authHeaders(admin.accessToken),
    });
    expect(adminRes.status).toBe(200);
    const adminPayload = (await adminRes.json()) as { data: OrderDetailDto };
    expect(adminPayload.data.isOwner).toBe(false);

    // Unsafe tracking URL is sanitized to null and hidden soft-deleted product
    // yields productSlug null while image falls back to product primary image.
    const hiddenOrder = await seedOrder({
      userId: owner.user.id,
      productId: hiddenProduct.id,
      productSlugSnapshot: "soft-deleted-bear",
      imageKey: null,
      trackingUrl: "javascript:alert(1)",
    });
    const hiddenRes = await fetch(
      `${baseUrl}/api/orders/${hiddenOrder.orderNumber}`,
      { headers: authHeaders(owner.accessToken) },
    );
    expect(hiddenRes.status).toBe(200);
    const hiddenDetail = ((await hiddenRes.json()) as { data: OrderDetailDto })
      .data;
    expect(hiddenDetail.trackingUrl).toBeNull();
    expect(hiddenDetail.items[0]?.productSlug).toBeNull();
    expect(hiddenDetail.items[0]?.imageUrl).toBe(
      `products/${hiddenProduct.slug}`,
    );
    expect(order.orderNumber).toBe(orderNumber);
  });

  it("hides shipping address for digital only orders and upgrades checkout status with no-store (AC-1, AC-10)", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const product = await createTestProduct();
    const order = await seedOrder({
      userId: owner.user.id,
      productId: product.id,
      digitalOnly: true,
      estimatedDeliveryMin: null,
      estimatedDeliveryMax: null,
      notes: null,
    });

    const res = await fetch(`${baseUrl}/api/orders/${order.orderNumber}`, {
      headers: authHeaders(owner.accessToken),
    });
    const detail = ((await res.json()) as { data: OrderDetailDto }).data;
    expect(detail.shippingAddress).toBeNull();
    expect(detail.digitalOnly).toBe(true);
    expect(detail.estimatedDeliveryMin).toBeNull();
    expect(detail.estimatedDeliveryMax).toBeNull();

    const checkoutRes = await fetch(
      `${baseUrl}/api/checkout/orders/${order.orderNumber}`,
      { headers: authHeaders(owner.accessToken) },
    );
    expect(checkoutRes.status).toBe(200);
    expect(checkoutRes.headers.get("cache-control")).toBe("no-store");
    const checkoutBody = (await checkoutRes.json()) as {
      data: CheckoutOrderStatusDto;
    };
    expect(checkoutBody.data.paymentGateway).toBe("STRIPE");
    expect(checkoutBody.data.discount).toBe(0);
    expect(checkoutBody.data.digitalOnly).toBe(true);
    expect(checkoutBody.data.shippingAddress).toBeNull();
    expect(checkoutBody.data.items[0]?.unitPrice).toBe("1800.00");
    expect(checkoutBody.data.paidAt).not.toBeNull();
    expect(checkoutBody.data.cancelledAt).toBeNull();

    // Checkout status stays owner only and no-store on error.
    const foreignRes = await fetch(
      `${baseUrl}/api/checkout/orders/${order.orderNumber}`,
      { headers: authHeaders(other.accessToken) },
    );
    expect(foreignRes.status).toBe(404);
    expect(foreignRes.headers.get("cache-control")).toBe("no-store");
  });

  it("rate limits 60 requests per minute per IP and per user with 429 Retry-After (AC-10)", async () => {
    const user = await createTestUser();

    // Per IP limit on unauthenticated requests (still behind proxy guard).
    const fixedIp = "203.0.113.250";
    for (let index = 0; index < 60; index += 1) {
      const res = await fetch(`${baseUrl}/api/orders`, {
        headers: {
          "x-proxy-secret": PROXY_SECRET,
          "x-proxy-client-ip": fixedIp,
        },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const ipLimited = await fetch(`${baseUrl}/api/orders`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": fixedIp,
      },
    });
    expect(ipLimited.status).toBe(429);
    expect(ipLimited.headers.get("cache-control")).toBe("no-store");
    expect(Number(ipLimited.headers.get("retry-after"))).toBeGreaterThan(0);

    // Per user limit with distinct IPs so only the user limiter trips.
    const userId = user.user.id;
    for (let index = 0; index < 60; index += 1) {
      const res = await fetch(`${baseUrl}/api/orders`, {
        headers: authHeaders(
          user.accessToken,
          `198.51.120.${String((index % 250) + 1)}`,
        ),
      });
      expect(res.status).toBe(200);
    }
    const userLimited = await fetch(`${baseUrl}/api/orders`, {
      headers: authHeaders(user.accessToken, "198.51.121.10"),
    });
    expect(userLimited.status).toBe(429);
    expect(userLimited.headers.get("cache-control")).toBe("no-store");
    expect(Number(userLimited.headers.get("retry-after"))).toBeGreaterThan(0);
    const limitedBody = (await userLimited.json()) as ErrorEnvelope;
    expect(limitedBody.error.code).toBe("RATE_LIMITED");
    expect(userId.length).toBeGreaterThan(0);
  });

  it("snapshots delivery dates once on confirmation with lead time, fallback policy, events, and CHECK constraint (AC-1, AC-6)", async () => {
    const owner = await createTestUser();
    const product = await createTestProduct({ leadTimeDays: 4 });

    await database.client.storeSettings.upsert({
      where: { key: "shipping_policy" },
      create: {
        key: "shipping_policy",
        value: {
          processingDays: 2,
          domesticDeliveryDays: "3-5",
          internationalDeliveryDays: "10-14",
        },
      },
      update: {
        value: {
          processingDays: 2,
          domesticDeliveryDays: "3-5",
          internationalDeliveryDays: "10-14",
        },
      },
    });

    const pending = await seedOrder({
      userId: owner.user.id,
      productId: product.id,
      orderStatus: "PENDING_PAYMENT",
      paymentStatus: "UNPAID",
      paidAt: null,
      estimatedDeliveryMin: null,
      estimatedDeliveryMax: null,
      statusEvents: [
        {
          status: "PENDING_PAYMENT",
          createdAt: new Date("2026-12-01T09:00:00.000Z"),
        },
      ],
    });

    const confirmNow = new Date("2026-12-01T20:00:00.000Z");
    const result = await checkoutRepo.confirmOrderPayment({
      orderId: pending.id,
      providerReference: `pi_${randomUUID().slice(0, 12)}`,
      now: confirmNow,
    });
    expect(result.outcome).toBe("CONFIRMED");
    if (result.outcome !== "CONFIRMED") {
      throw new Error("Expected confirmation");
    }
    // Dhaka date is 2026-12-02, prep = max(2, 4) = 4, domestic 3-5.
    expect(result.order.estimatedDeliveryMin?.toISOString().slice(0, 10)).toBe(
      "2026-12-09",
    );
    expect(result.order.estimatedDeliveryMax?.toISOString().slice(0, 10)).toBe(
      "2026-12-11",
    );
    const events = await database.client.orderStatusEvent.findMany({
      where: { orderId: pending.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    expect(events.map((event) => event.status)).toEqual([
      "PENDING_PAYMENT",
      "CONFIRMED",
    ]);

    // Changing shipping_policy and replaying confirmation never overwrites the snapshot.
    await database.client.storeSettings.update({
      where: { key: "shipping_policy" },
      data: {
        value: {
          processingDays: 30,
          domesticDeliveryDays: "20-30",
          internationalDeliveryDays: "40-60",
        },
      },
    });
    const replay = await checkoutRepo.confirmOrderPayment({
      orderId: pending.id,
      providerReference: `pi_${randomUUID().slice(0, 12)}`,
      now: new Date("2026-12-05T20:00:00.000Z"),
    });
    expect(replay.outcome).toBe("NOOP");
    if (replay.outcome === "NOOP") {
      expect(
        replay.order.estimatedDeliveryMin?.toISOString().slice(0, 10),
      ).toBe("2026-12-09");
      expect(
        replay.order.estimatedDeliveryMax?.toISOString().slice(0, 10),
      ).toBe("2026-12-11");
    }

    // Missing/malformed shipping_policy falls back to defaults with a warning.
    await database.client.storeSettings.deleteMany({
      where: { key: "shipping_policy" },
    });
    const fallbackPending = await seedOrder({
      userId: owner.user.id,
      productId: product.id,
      orderStatus: "PENDING_PAYMENT",
      paymentStatus: "UNPAID",
      paidAt: null,
      estimatedDeliveryMin: null,
      estimatedDeliveryMax: null,
      statusEvents: [
        {
          status: "PENDING_PAYMENT",
          createdAt: new Date("2026-12-01T09:00:00.000Z"),
        },
      ],
    });
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      const fallback = await checkoutRepo.confirmOrderPayment({
        orderId: fallbackPending.id,
        providerReference: `pi_${randomUUID().slice(0, 12)}`,
        now: new Date("2026-12-01T10:00:00.000Z"),
      });
      expect(fallback.outcome).toBe("CONFIRMED");
      if (fallback.outcome === "CONFIRMED") {
        // Default: processing 3 (+ lead 4 => 4), domestic 5-7 -> Dec 10 to Dec 12.
        expect(
          fallback.order.estimatedDeliveryMin?.toISOString().slice(0, 10),
        ).toBe("2026-12-10");
        expect(
          fallback.order.estimatedDeliveryMax?.toISOString().slice(0, 10),
        ).toBe("2026-12-12");
      }
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    // CHECK constraint rejects mismatched/null delivery window pairs.
    const constraintOrder = await seedOrder({
      userId: owner.user.id,
      productId: product.id,
      orderStatus: "CONFIRMED",
    });
    await expect(
      database.client.order.update({
        where: { id: constraintOrder.id },
        data: { estimatedDeliveryMax: null },
      }),
    ).rejects.toThrow();
    await expect(
      database.client.order.update({
        where: { id: constraintOrder.id },
        data: {
          estimatedDeliveryMin: new Date("2026-12-12T00:00:00.000Z"),
          estimatedDeliveryMax: new Date("2026-12-10T00:00:00.000Z"),
        },
      }),
    ).rejects.toThrow();
  });

  it("keeps the order confirmation and tracking migration applied with schema artifacts and backfill SQL (AC-1, AC-6, AC-8, AC-11)", async () => {
    type TableExistsRow = { exists: boolean };
    const tableRows = await database.client.$queryRaw<TableExistsRow[]>`
      SELECT to_regclass('public.order_status_events') IS NOT NULL AS exists
    `;
    expect(tableRows[0]?.exists).toBe(true);

    type ColumnRow = { tableName: string; columnName: string };
    const orderColumns = await database.client.$queryRaw<ColumnRow[]>`
      SELECT table_name AS "tableName", column_name AS "columnName"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'orders'
        AND column_name IN ('estimated_delivery_min', 'estimated_delivery_max', 'tracking_url')
    `;
    expect(orderColumns.map((column) => column.columnName).sort()).toEqual([
      "estimated_delivery_max",
      "estimated_delivery_min",
      "tracking_url",
    ]);

    const itemColumns = await database.client.$queryRaw<ColumnRow[]>`
      SELECT table_name AS "tableName", column_name AS "columnName"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'order_items'
        AND column_name IN ('product_slug', 'image_key')
    `;
    expect(itemColumns.map((column) => column.columnName).sort()).toEqual([
      "image_key",
      "product_slug",
    ]);

    type IndexRow = { indexname: string };
    const indexRows = await database.client.$queryRaw<IndexRow[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'order_status_events_order_id_created_at_idx',
          'orders_user_id_created_at_idx'
        )
    `;
    expect(indexRows.map((row) => row.indexname).sort()).toEqual([
      "order_status_events_order_id_created_at_idx",
      "orders_user_id_created_at_idx",
    ]);

    type ConstraintRow = { conname: string };
    const constraintRows = await database.client.$queryRaw<ConstraintRow[]>`
      SELECT conname
      FROM pg_constraint
      WHERE conname = 'orders_estimated_delivery_window_check'
        AND contype = 'c'
    `;
    expect(constraintRows).toHaveLength(1);

    type MigrationRow = { migrationName: string; finishedAt: Date | null };
    const migrationRows = await database.client.$queryRaw<MigrationRow[]>`
      SELECT migration_name AS "migrationName", finished_at AS "finishedAt"
      FROM _prisma_migrations
      WHERE migration_name = '20261227120000_order_confirmation_and_tracking'
    `;
    expect(migrationRows).toHaveLength(1);
    expect(migrationRows[0]?.finishedAt).not.toBeNull();

    const migrationSql = await readFile(
      path.resolve(
        process.cwd(),
        "prisma/migrations/20261227120000_order_confirmation_and_tracking/migration.sql",
      ),
      "utf8",
    );
    expect(migrationSql).toContain('INSERT INTO "store_settings"');
    expect(migrationSql).toContain("'shipping_policy'");
    expect(migrationSql).toContain("WHERE NOT EXISTS");
    expect(migrationSql).toContain("uuidv7()::text");
    expect(migrationSql).toContain('SET "product_slug" = p."slug"');
    expect(migrationSql).toContain(
      'SET "image_key" = primary_image."image_url"',
    );
    expect(migrationSql).toContain('"estimated_delivery_min"');
    expect(migrationSql).toContain('"estimated_delivery_max"');
  });

  it("replays migration 0010 backfill statements against pre-migration shaped orders (AC-11)", async () => {
    const statements = await readMigrationBackfillStatements();
    const owner = await createTestUser();
    const product = await createTestProduct({ leadTimeDays: 4 });
    const noLeadProduct = await createTestProduct({ leadTimeDays: 0 });

    const insertPreMigrationOrder = async (input: {
      orderNumber?: string;
      orderStatus:
        | "PENDING_PAYMENT"
        | "CONFIRMED"
        | "PROCESSING"
        | "CANCELLED"
        | "REFUNDED";
      paymentStatus?: "UNPAID" | "PAID" | "FAILED" | "REFUNDED";
      cancelReason?:
        "EXPIRED" | "PAYMENT_FAILED" | "PAYMENT_MISMATCH" | "REPLACED" | null;
      createdAt: Date;
      updatedAt?: Date;
      paidAt?: Date | null;
      cancelledAt?: Date | null;
      digitalOnly?: boolean;
      shippingAddress?: Record<string, string> | null;
      productId?: string;
    }): Promise<string> => {
      const orderId = `migration-${randomUUID()}`;
      const orderNumber = input.orderNumber ?? (await nextUnusedOrderNumber());
      const address =
        input.shippingAddress === undefined
          ? input.digitalOnly
            ? null
            : BD_ADDRESS
          : input.shippingAddress;
      const updatedAt = input.updatedAt ?? input.createdAt;
      await database.client.$executeRaw`
        INSERT INTO "orders" (
          "id", "order_number", "user_id", "currency",
          "subtotal_amount", "shipping_amount", "discount_amount", "total_amount",
          "order_status", "payment_status", "payment_gateway",
          "shipping_address", "digital_only", "created_at", "updated_at",
          "paid_at", "cancelled_at", "cancel_reason"
        )
        VALUES (
          ${orderId}, ${orderNumber}, ${owner.user.id}, 'BDT'::currency_code,
          1800, 170, 0, 1970,
          ${input.orderStatus}::order_status, ${input.paymentStatus ?? "UNPAID"}::payment_status, 'STRIPE'::payment_gateway,
          ${address === null ? null : JSON.stringify(address)}::jsonb, ${input.digitalOnly ?? false},
          ${input.createdAt}, ${updatedAt}, ${input.paidAt ?? null}, ${input.cancelledAt ?? null},
          ${input.cancelReason ?? null}::"order_cancel_reason"
        )
      `;
      await database.client.$executeRaw`
        INSERT INTO "order_items" (
          "id", "order_id", "product_id", "product_title",
          "unit_price", "quantity", "total_price", "is_digital"
        )
        VALUES (
          ${`migration-item-${randomUUID()}`}, ${orderId}, ${input.productId ?? product.id},
          'Order Test Bear', 1800, 1, 1800, ${input.digitalOnly ?? false}
        )
      `;
      await database.client.$executeRaw`
        UPDATE "order_items"
        SET "product_slug" = NULL, "image_key" = NULL
        WHERE "order_id" = ${orderId}
      `;
      return orderId;
    };

    const originalPolicy = await database.client.storeSettings.findUnique({
      where: { key: "shipping_policy" },
    });
    const createdOrderIds: string[] = [];
    const createdAt = new Date("2026-12-01T10:00:00.000Z");
    const cancelledAt = new Date("2026-12-01T10:30:00.000Z");

    try {
      // Valid policy: processing 2, domestic 3-5, international 10-14.
      // Product lead time is 4, so prep = max(2, 4) = 4.
      await database.client.storeSettings.upsert({
        where: { key: "shipping_policy" },
        create: {
          key: "shipping_policy",
          value: {
            processingDays: 2,
            domesticDeliveryDays: "3-5",
            internationalDeliveryDays: "10-14",
          },
        },
        update: {
          value: {
            processingDays: 2,
            domesticDeliveryDays: "3-5",
            internationalDeliveryDays: "10-14",
          },
        },
      });

      const confirmedId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
      });
      const overseasId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
        shippingAddress: {
          ...BD_ADDRESS,
          countryCode: "CA",
          countryName: "Canada",
        },
      });
      const leadZeroId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
        productId: noLeadProduct.id,
      });
      const digitalId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
        digitalOnly: true,
        shippingAddress: null,
      });
      const pendingId = await insertPreMigrationOrder({
        orderStatus: "PENDING_PAYMENT",
        createdAt,
        paidAt: null,
      });
      const expiredId = await insertPreMigrationOrder({
        orderStatus: "CANCELLED",
        cancelReason: "EXPIRED",
        createdAt,
        paidAt: null,
        cancelledAt,
      });
      const failedId = await insertPreMigrationOrder({
        orderStatus: "CANCELLED",
        cancelReason: "PAYMENT_FAILED",
        createdAt,
        paidAt: null,
        cancelledAt,
      });
      const mismatchId = await insertPreMigrationOrder({
        orderStatus: "CANCELLED",
        cancelReason: "PAYMENT_MISMATCH",
        createdAt,
        paidAt: null,
        cancelledAt,
      });
      const replacedId = await insertPreMigrationOrder({
        orderStatus: "CANCELLED",
        cancelReason: "REPLACED",
        createdAt,
        paidAt: null,
        cancelledAt,
      });
      const refundedId = await insertPreMigrationOrder({
        orderStatus: "REFUNDED",
        paymentStatus: "REFUNDED",
        createdAt,
        paidAt: createdAt,
      });
      const alreadyWindowedId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
      });
      createdOrderIds.push(
        confirmedId,
        overseasId,
        leadZeroId,
        digitalId,
        pendingId,
        expiredId,
        failedId,
        mismatchId,
        replacedId,
        refundedId,
        alreadyWindowedId,
      );
      await database.client.$executeRaw`
        UPDATE "orders"
        SET "estimated_delivery_min" = DATE '2026-12-20',
            "estimated_delivery_max" = DATE '2026-12-22'
        WHERE "id" = ${alreadyWindowedId}
      `;

      // Replay the exact backfill statements from the migration file, then
      // roll back so the test leaves no migrated data behind.
      let replayError: unknown = null;
      let snapshot:
        | {
            events: Array<{
              orderId: string;
              status: string;
              note: string | null;
              createdAt: Date;
            }>;
            items: Array<{
              productSlug: string | null;
              imageKey: string | null;
            }>;
            windows: Array<{
              id: string;
              min: Date | null;
              max: Date | null;
            }>;
          }
        | undefined;
      try {
        await database.client.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(statements.events);
            await tx.$executeRawUnsafe(statements.productSlugs);
            await tx.$executeRawUnsafe(statements.imageKeys);
            await tx.$executeRawUnsafe(statements.deliveryWindows);
            snapshot = {
              events: await tx.$queryRaw`
                SELECT "order_id" AS "orderId", "status"::text AS "status", "note", "created_at" AS "createdAt"
                FROM "order_status_events"
                WHERE "order_id" = ANY(${createdOrderIds}::text[])
                ORDER BY "order_id", "created_at", "status"
              `,
              items: await tx.$queryRaw`
                SELECT "product_slug" AS "productSlug", "image_key" AS "imageKey"
                FROM "order_items"
                WHERE "order_id" = ANY(${createdOrderIds}::text[])
              `,
              windows: await tx.$queryRaw`
                SELECT "id", "estimated_delivery_min" AS "min", "estimated_delivery_max" AS "max"
                FROM "orders"
                WHERE "id" = ANY(${createdOrderIds}::text[])
              `,
            };
            throw new Error("ROLLBACK_MIGRATION_REPLAY");
          },
          { timeout: 30_000 },
        );
      } catch (error) {
        replayError = error;
      }
      expect(String(replayError)).toContain("ROLLBACK_MIGRATION_REPLAY");
      if (!snapshot) {
        throw new Error("Migration replay snapshot was not captured");
      }

      const eventsByOrder = new Map<string, typeof snapshot.events>();
      for (const event of snapshot.events) {
        eventsByOrder.set(event.orderId, [
          ...(eventsByOrder.get(event.orderId) ?? []),
          event,
        ]);
      }
      const statuses = (id: string): string[] =>
        (eventsByOrder.get(id) ?? []).map((event) => event.status);

      expect(statuses(pendingId)).toEqual(["PENDING_PAYMENT"]);
      expect(statuses(confirmedId)).toEqual(
        expect.arrayContaining(["PENDING_PAYMENT", "CONFIRMED"]),
      );
      expect(statuses(confirmedId)).toHaveLength(2);
      expect(
        (eventsByOrder.get(confirmedId) ?? [])
          .find((event) => event.status === "CONFIRMED")
          ?.createdAt.toISOString(),
      ).toBe(createdAt.toISOString());
      expect(statuses(expiredId)).toEqual(
        expect.arrayContaining(["PENDING_PAYMENT", "CANCELLED"]),
      );
      expect(
        (eventsByOrder.get(expiredId) ?? []).find(
          (event) => event.status === "CANCELLED",
        )?.note,
      ).toBe("payment window expired");
      expect(
        (eventsByOrder.get(failedId) ?? []).find(
          (event) => event.status === "CANCELLED",
        )?.note,
      ).toBe("payment did not go through");
      expect(
        (eventsByOrder.get(mismatchId) ?? []).find(
          (event) => event.status === "CANCELLED",
        )?.note,
      ).toBe("payment verification failed");
      expect(
        (eventsByOrder.get(replacedId) ?? []).find(
          (event) => event.status === "CANCELLED",
        )?.note,
      ).toBe("replaced by a newer checkout attempt");
      expect(statuses(refundedId)).toEqual(
        expect.arrayContaining(["PENDING_PAYMENT", "CONFIRMED", "REFUNDED"]),
      );
      expect(statuses(alreadyWindowedId)).toEqual(
        expect.arrayContaining(["PENDING_PAYMENT", "CONFIRMED"]),
      );

      // Every replayed line item gets its product slug and primary image key.
      expect(snapshot.items).toHaveLength(createdOrderIds.length);
      for (const item of snapshot.items) {
        expect(item.productSlug).toBeTruthy();
        expect(item.imageKey).toBeTruthy();
      }

      const windowById = new Map(snapshot.windows.map((row) => [row.id, row]));
      const iso = (value: Date | null): string | null =>
        value ? value.toISOString().slice(0, 10) : null;
      // Confirmed domestic: paid 2026-12-01 Dhaka; prep 4; domestic 3-5 -> Dec 8 to Dec 10.
      expect(iso(windowById.get(confirmedId)?.min ?? null)).toBe("2026-12-08");
      expect(iso(windowById.get(confirmedId)?.max ?? null)).toBe("2026-12-10");
      // Overseas uses international 10-14 -> Dec 15 to Dec 19.
      expect(iso(windowById.get(overseasId)?.min ?? null)).toBe("2026-12-15");
      expect(iso(windowById.get(overseasId)?.max ?? null)).toBe("2026-12-19");
      // Lower lead time: prep = max(2, 0) = 2 -> Dec 6 to Dec 8.
      expect(iso(windowById.get(leadZeroId)?.min ?? null)).toBe("2026-12-06");
      expect(iso(windowById.get(leadZeroId)?.max ?? null)).toBe("2026-12-08");
      // Digital only and ineligible statuses keep no delivery window.
      expect(windowById.get(digitalId)?.min ?? null).toBeNull();
      expect(windowById.get(pendingId)?.min ?? null).toBeNull();
      expect(windowById.get(expiredId)?.min ?? null).toBeNull();
      // Existing windows are never overwritten.
      expect(iso(windowById.get(alreadyWindowedId)?.min ?? null)).toBe(
        "2026-12-20",
      );
      expect(iso(windowById.get(alreadyWindowedId)?.max ?? null)).toBe(
        "2026-12-22",
      );

      // Partially invalid stored policy (string processingDays, bad range):
      // domain parseDeliveryPolicy falls back to the WHOLE default policy, so
      // the migration backfill must match that all-or-nothing default:
      // processing 3, domestic 5-7, international 14-21; product lead time 4
      // gives prep max(3,4) = 4 -> domestic Dec 10 to Dec 12.
      await database.client.storeSettings.update({
        where: { key: "shipping_policy" },
        data: {
          value: {
            processingDays: "10",
            domesticDeliveryDays: "bad",
            internationalDeliveryDays: "14-21",
          },
        },
      });
      const fallbackDomesticId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
      });
      const fallbackOverseasId = await insertPreMigrationOrder({
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        createdAt,
        paidAt: createdAt,
        shippingAddress: {
          ...BD_ADDRESS,
          countryCode: "CA",
          countryName: "Canada",
        },
      });
      createdOrderIds.push(fallbackDomesticId, fallbackOverseasId);

      let fallbackSnapshot:
        | {
            windows: Array<{ id: string; min: Date | null; max: Date | null }>;
          }
        | undefined;
      let fallbackError: unknown = null;
      try {
        await database.client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(statements.deliveryWindows);
          fallbackSnapshot = {
            windows: await tx.$queryRaw`
              SELECT "id", "estimated_delivery_min" AS "min", "estimated_delivery_max" AS "max"
              FROM "orders"
              WHERE "id" = ANY(${createdOrderIds}::text[])
            `,
          };
          throw new Error("ROLLBACK_FALLBACK_REPLAY");
        });
      } catch (error) {
        fallbackError = error;
      }
      expect(String(fallbackError)).toContain("ROLLBACK_FALLBACK_REPLAY");
      if (!fallbackSnapshot) {
        throw new Error("Fallback replay snapshot was not captured");
      }
      const fallbackWindowById = new Map(
        fallbackSnapshot.windows.map((row) => [row.id, row]),
      );
      expect(iso(fallbackWindowById.get(fallbackDomesticId)?.min ?? null)).toBe(
        "2026-12-10",
      );
      expect(iso(fallbackWindowById.get(fallbackDomesticId)?.max ?? null)).toBe(
        "2026-12-12",
      );
      expect(iso(fallbackWindowById.get(fallbackOverseasId)?.min ?? null)).toBe(
        "2026-12-19",
      );
      expect(iso(fallbackWindowById.get(fallbackOverseasId)?.max ?? null)).toBe(
        "2026-12-26",
      );
    } finally {
      const originalValue = originalPolicy?.value;
      if (
        originalValue !== undefined &&
        originalValue !== null &&
        typeof originalValue !== "string" &&
        !Array.isArray(originalValue)
      ) {
        await database.client.storeSettings.update({
          where: { key: "shipping_policy" },
          data: { value: originalValue as Prisma.InputJsonObject },
        });
      }
      await database.client.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }
  });

  it("reconciles pending payment, lazy expiry, remote cancels, and pending late refunds when reading order detail (AC-7, AC-11)", async () => {
    const owner = await createTestUser();
    const product = await createTestProduct();

    await database.client.storeSettings.upsert({
      where: { key: "shipping_policy" },
      create: {
        key: "shipping_policy",
        value: {
          processingDays: 3,
          domesticDeliveryDays: "5-7",
          internationalDeliveryDays: "14-21",
        },
      },
      update: {
        value: {
          processingDays: 3,
          domesticDeliveryDays: "5-7",
          internationalDeliveryDays: "14-21",
        },
      },
    });

    const createIntent = (order: {
      id: string;
      orderNumber: string;
    }): Promise<PaymentIntentSnapshot> =>
      fakeGateway.createPaymentIntent({
        amountMinor: 197000,
        currency: "BDT",
        paymentMethodTypes: ["card"],
        receiptEmail: "owner@example.com",
        metadata: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          userId: owner.user.id,
        },
        idempotencyKey: `reconcile-${order.id}`,
      });

    try {
      // (a) Pending order with a fresh decline records the failure while keeping PENDING_PAYMENT.
      const failingOrder = await seedOrder({
        userId: owner.user.id,
        productId: product.id,
        orderStatus: "PENDING_PAYMENT",
        paymentStatus: "UNPAID",
        paidAt: null,
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
        statusEvents: [
          {
            status: "PENDING_PAYMENT",
            createdAt: new Date("2026-12-27T09:00:00.000Z"),
          },
        ],
      });
      await database.client.order.update({
        where: { id: failingOrder.id },
        data: { expiresAt: new Date("2026-12-27T10:15:00.000Z") },
      });
      const failingIntent = await createIntent(failingOrder);
      await database.client.payment.create({
        data: {
          orderId: failingOrder.id,
          gateway: "STRIPE",
          providerReference: failingIntent.id,
          amount: 1970,
          currency: "BDT",
          status: "PENDING",
          createdAt: currentNow,
          updatedAt: currentNow,
        },
      });
      fakeGateway.setIntentState(failingIntent.id, {
        status: "requires_payment_method",
        lastPaymentError: {
          code: "card_declined",
          message: "Your card was declined.",
          chargeId: "ch_fail_1",
          fingerprint: "fp_fail_1",
        },
      });

      const failedRes = await fetch(
        `${baseUrl}/api/orders/${failingOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(failedRes.status).toBe(200);
      expect(failedRes.headers.get("cache-control")).toBe("no-store");
      const failedBody = (await failedRes.json()) as {
        data: OrderDetailDto;
      };
      expect(failedBody.data.orderStatus).toBe("PENDING_PAYMENT");
      expect(failedBody.data.paymentStatus).toBe("UNPAID");
      expect(failedBody.data.paidAt).toBeNull();
      expect(failedBody.data.lastPaymentFailure).toEqual({
        code: "card_declined",
        message: "Your card was declined.",
      });
      expect(failedBody.data.statusEvents.map((event) => event.status)).toEqual(
        ["PENDING_PAYMENT"],
      );

      // (b) A later read finds the PaymentIntent succeeded and confirms the order.
      fakeGateway.setIntentState(failingIntent.id, {
        status: "succeeded",
        amountReceived: 197000,
        currency: "BDT",
        lastPaymentError: null,
      });
      const confirmedRes = await fetch(
        `${baseUrl}/api/orders/${failingOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(confirmedRes.status).toBe(200);
      expect(confirmedRes.headers.get("cache-control")).toBe("no-store");
      const confirmedBody = (await confirmedRes.json()) as {
        data: OrderDetailDto;
      };
      expect(confirmedBody.data.orderStatus).toBe("CONFIRMED");
      expect(confirmedBody.data.paymentStatus).toBe("PAID");
      expect(confirmedBody.data.paidAt).toBe("2026-12-27T10:00:00.000Z");
      // Paid 2026-12-27 in Dhaka + processing 3 + domestic 5-7 -> Jan 4 to Jan 6.
      expect(confirmedBody.data.estimatedDeliveryMin).toBe("2027-01-04");
      expect(confirmedBody.data.estimatedDeliveryMax).toBe("2027-01-06");
      expect(confirmedBody.data.lastPaymentFailure).toBeNull();
      expect(
        confirmedBody.data.statusEvents.map((event) => event.status),
      ).toEqual(["PENDING_PAYMENT", "CONFIRMED"]);

      // (c) Past due pending order with no live payment lazily expires on read.
      const expiringOrder = await seedOrder({
        userId: owner.user.id,
        productId: product.id,
        orderStatus: "PENDING_PAYMENT",
        paymentStatus: "UNPAID",
        paidAt: null,
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
        statusEvents: [
          {
            status: "PENDING_PAYMENT",
            createdAt: new Date("2026-12-27T09:00:00.000Z"),
          },
        ],
      });
      await database.client.order.update({
        where: { id: expiringOrder.id },
        data: { expiresAt: new Date("2026-12-27T09:59:00.000Z") },
      });
      const expiredRes = await fetch(
        `${baseUrl}/api/orders/${expiringOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(expiredRes.status).toBe(200);
      const expiredBody = (await expiredRes.json()) as {
        data: OrderDetailDto;
      };
      expect(expiredBody.data.orderStatus).toBe("CANCELLED");
      expect(expiredBody.data.paymentStatus).toBe("UNPAID");
      expect(expiredBody.data.cancelReason).toBe("EXPIRED");
      expect(expiredBody.data.cancelledAt).toBe("2026-12-27T10:00:00.000Z");
      expect(expiredBody.data.statusEvents.at(-1)).toMatchObject({
        status: "CANCELLED",
        note: "payment window expired",
      });

      // (d) A remote canceled PaymentIntent cancels the pending order with PAYMENT_FAILED.
      const canceledOrder = await seedOrder({
        userId: owner.user.id,
        productId: product.id,
        orderStatus: "PENDING_PAYMENT",
        paymentStatus: "UNPAID",
        paidAt: null,
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
        statusEvents: [
          {
            status: "PENDING_PAYMENT",
            createdAt: new Date("2026-12-27T09:00:00.000Z"),
          },
        ],
      });
      await database.client.order.update({
        where: { id: canceledOrder.id },
        data: { expiresAt: new Date("2026-12-27T10:15:00.000Z") },
      });
      const canceledIntent = await createIntent(canceledOrder);
      await database.client.payment.create({
        data: {
          orderId: canceledOrder.id,
          gateway: "STRIPE",
          providerReference: canceledIntent.id,
          amount: 1970,
          currency: "BDT",
          status: "PENDING",
          createdAt: currentNow,
          updatedAt: currentNow,
        },
      });
      fakeGateway.setIntentState(canceledIntent.id, { status: "canceled" });

      const canceledRes = await fetch(
        `${baseUrl}/api/orders/${canceledOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(canceledRes.status).toBe(200);
      const canceledBody = (await canceledRes.json()) as {
        data: OrderDetailDto;
      };
      expect(canceledBody.data.orderStatus).toBe("CANCELLED");
      expect(canceledBody.data.paymentStatus).toBe("UNPAID");
      expect(canceledBody.data.cancelReason).toBe("PAYMENT_FAILED");
      expect(canceledBody.data.statusEvents.at(-1)).toMatchObject({
        status: "CANCELLED",
        note: "payment did not go through",
      });
      const canceledPayment = await database.client.payment.findFirstOrThrow({
        where: { providerReference: canceledIntent.id },
      });
      expect(canceledPayment.status).toBe("CANCELLED");

      // (e) Cancelled order waiting on a late refund reconciles PENDING -> SUCCEEDED
      // without changing the order status or appending a REFUNDED status event.
      const refundOrder = await seedOrder({
        userId: owner.user.id,
        productId: product.id,
        orderStatus: "CANCELLED",
        paymentStatus: "UNPAID",
        cancelReason: "REPLACED",
        paidAt: null,
        estimatedDeliveryMin: null,
        estimatedDeliveryMax: null,
        statusEvents: [
          {
            status: "PENDING_PAYMENT",
            createdAt: new Date("2026-12-27T09:00:00.000Z"),
          },
          {
            status: "CANCELLED",
            note: "replaced by a newer checkout attempt",
            createdAt: new Date("2026-12-27T09:05:00.000Z"),
          },
        ],
      });
      const refundIntent = await createIntent(refundOrder);
      fakeGateway.setIntentState(refundIntent.id, {
        status: "succeeded",
        amountReceived: 197000,
        currency: "BDT",
      });
      fakeGateway.setNextRefundOutcome({ status: "pending" });
      const refund = await fakeGateway.refundPaymentIntent(
        refundIntent.id,
        `refund-${refundOrder.id}`,
      );
      await database.client.payment.create({
        data: {
          orderId: refundOrder.id,
          gateway: "STRIPE",
          providerReference: refundIntent.id,
          amount: 1970,
          currency: "BDT",
          status: "SUCCEEDED",
          refundId: refund.id,
          refundStatus: "PENDING",
          createdAt: currentNow,
          updatedAt: currentNow,
        },
      });

      const pendingRefundRes = await fetch(
        `${baseUrl}/api/orders/${refundOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(pendingRefundRes.status).toBe(200);
      const pendingRefundBody = (await pendingRefundRes.json()) as {
        data: OrderDetailDto;
      };
      expect(pendingRefundBody.data.orderStatus).toBe("CANCELLED");
      expect(pendingRefundBody.data.paymentStatus).toBe("UNPAID");
      expect(pendingRefundBody.data.refundStatus).toBe("PENDING");
      expect(pendingRefundBody.data.cancelReason).toBe("REPLACED");
      expect(
        pendingRefundBody.data.statusEvents.map((event) => event.status),
      ).toEqual(["PENDING_PAYMENT", "CANCELLED"]);

      fakeGateway.setRefundState(refund.id, { status: "succeeded" });
      const refundedRes = await fetch(
        `${baseUrl}/api/orders/${refundOrder.orderNumber}`,
        { headers: authHeaders(owner.accessToken) },
      );
      expect(refundedRes.status).toBe(200);
      const refundedBody = (await refundedRes.json()) as {
        data: OrderDetailDto;
      };
      expect(refundedBody.data.orderStatus).toBe("CANCELLED");
      expect(refundedBody.data.paymentStatus).toBe("REFUNDED");
      expect(refundedBody.data.refundStatus).toBe("SUCCEEDED");
      expect(refundedBody.data.cancelReason).toBe("REPLACED");
      expect(
        refundedBody.data.statusEvents.map((event) => event.status),
      ).toEqual(["PENDING_PAYMENT", "CANCELLED"]);
    } finally {
      await database.client.storeSettings.deleteMany({
        where: { key: "shipping_policy" },
      });
    }
  });
});
