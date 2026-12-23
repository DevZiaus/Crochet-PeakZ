import { randomUUID } from "node:crypto";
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
  CheckoutOrderCreateResponseDto,
  CheckoutOrderStatusDto,
  CheckoutPayloadDto,
  CheckoutQuoteDto,
} from "@crochet-peakz/shared";
import { createApp } from "../../app.js";
import type { ApiEnv } from "../../config/env.js";
import {
  PaymentAmountTooSmallError,
  PaymentProviderError,
} from "../../application/checkout/errors.js";
import {
  expireSingleOrder,
  expireStaleOrdersBatch,
} from "../../application/checkout/expire-orders.js";
import { getCheckout } from "../../application/checkout/get-checkout.js";
import type { CheckoutLogger } from "../../application/checkout/ports.js";
import { JwtTokenService } from "../../infrastructure/auth/jwt-token-service.js";
import { PrismaCartRepository } from "../../infrastructure/database/cart.repository.js";
import {
  PrismaCheckoutRepository,
  WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS,
} from "../../infrastructure/database/checkout.repository.js";
import {
  createDatabase,
  type Database,
} from "../../infrastructure/database/prisma.js";
import { DisabledPaymentGateway } from "../../infrastructure/payments/disabled-gateway.js";
import { identityImageUrls } from "../../test-support/catalog-fakes.js";
import { FakeStripeGateway } from "../../test-support/fake-stripe-gateway.js";
import { createCheckoutRouter } from "./checkout.routes.js";
import { createStripeWebhookRouter } from "./stripe-webhook.routes.js";
import { createStripeTestSupportRouter } from "./test-support.routes.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });

const databaseUrl = process.env["DATABASE_URL"];
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PROXY_SECRET = "integration-checkout-proxy-secret-0123456789";

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}
const WEB_APP_URL = "http://web.integration.test";
const JWT_SECRET = "integration-checkout-jwt-secret-0123456789abcdef";
const REFRESH_SECRET = "integration-checkout-refresh-secret-0123456789ab";

const VALID_BD_ADDRESS = {
  fullName: "Nadia Rahman",
  phone: "+880 1711-000000",
  streetAddress: "House 12, Road 4, Dhanmondi",
  city: "Dhaka",
  stateDivision: "Dhaka",
  postalCode: "1205",
  countryCode: "BD",
};

const VALID_CA_ADDRESS = {
  fullName: "Nadia Rahman",
  phone: "+1 416-555-0199",
  streetAddress: "250 Bloor Street East",
  city: "Toronto",
  stateDivision: "ON",
  postalCode: "M4W 1E6",
  countryCode: "CA",
};

const recordedLogs: Array<{
  level: string;
  event: string;
  fields: Record<string, unknown>;
}> = [];

const silentLogger: CheckoutLogger = {
  info: (event, fields) => {
    recordedLogs.push({ level: "info", event, fields });
  },
  warn: (event, fields) => {
    recordedLogs.push({ level: "warn", event, fields });
  },
  error: (event, fields) => {
    recordedLogs.push({ level: "error", event, fields });
  },
};

interface ErrorEnvelope {
  error: {
    message: string;
    statusCode: number;
    code?: string;
    details?: Record<string, unknown>;
  };
}

describeWithDatabase("Checkout and Stripe API + PostgreSQL integration", () => {
  let database: Database;
  let server: Server;
  let baseUrl: string;
  let disabledServer: Server;
  let disabledBaseUrl: string;
  let tokens: JwtTokenService;
  let checkoutRepo: PrismaCheckoutRepository;
  let fakeGateway: FakeStripeGateway;

  const createdUserIds: string[] = [];
  const createdProductIds: string[] = [];
  const createdWebhookEventIds: string[] = [];

  let currentNow = new Date("2026-12-01T10:00:00.000Z");
  let ipCounter = 1;

  function nextIp(): string {
    ipCounter += 1;
    return `198.51.101.${String((ipCounter % 240) + 1)}`;
  }

  function authHeaders(
    accessToken: string,
    ip = nextIp(),
    origin = WEB_APP_URL,
  ): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-proxy-secret": PROXY_SECRET,
      "x-proxy-client-ip": ip,
      origin,
      cookie: `cp_access=${accessToken}`,
    };
  }

  async function createTestUser(options?: {
    role?: "CUSTOMER" | "ADMIN";
    emailVerified?: boolean;
    phone?: string | null;
  }): Promise<{
    user: { id: string; email: string; name: string; role: string };
    accessToken: string;
  }> {
    const email = `checkout-it-${randomUUID().slice(0, 10)}@example.com`;
    const user = await database.client.user.create({
      data: {
        name: options?.role === "ADMIN" ? "Checkout Admin" : "Checkout Buyer",
        email,
        phone: options?.phone ?? "+8801711111111",
        role: options?.role ?? "CUSTOMER",
        emailVerified: options?.emailVerified ?? true,
      },
    });
    createdUserIds.push(user.id);
    const accessToken = await tokens.signAccessToken({
      sub: user.id,
      role: user.role,
    });
    return { user, accessToken };
  }

  async function createTestProduct(input: {
    title: string;
    productType?: "STANDARD" | "ONE_OF_A_KIND";
    priceBdt?: number;
    priceUsd?: number;
    stockQuantity: number;
  }): Promise<{ id: string; variantId: string }> {
    const slug = `checkout-it-${randomUUID().slice(0, 10)}`;
    const product = await database.client.product.create({
      data: {
        title: input.title,
        slug,
        description: "Integration test crochet piece.",
        productType: input.productType ?? "STANDARD",
        priceBdt: input.priceBdt ?? 1500,
        priceUsd: input.priceUsd ?? 18,
        isActive: true,
        images: {
          create: {
            imageUrl: `products/${slug}`,
            altText: input.title,
            isPrimary: true,
            displayOrder: 0,
          },
        },
        variants: {
          create: {
            colorName: "Teal",
            stockQuantity: input.stockQuantity,
          },
        },
      },
      include: { variants: true },
    });
    createdProductIds.push(product.id);
    const variant = product.variants[0];
    if (!variant) {
      throw new Error("Expected variant");
    }
    return { id: product.id, variantId: variant.id };
  }

  async function seedCartItems(
    userId: string,
    items: Array<{ productId: string; variantId: string; quantity: number }>,
  ): Promise<void> {
    const cart = await database.client.cart.upsert({
      where: { userId },
      create: { userId, updatedAt: currentNow },
      update: { updatedAt: currentNow },
    });
    await database.client.cartItem.deleteMany({ where: { cartId: cart.id } });
    for (const item of items) {
      await database.client.cartItem.create({
        data: {
          cartId: cart.id,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
        },
      });
    }
  }

  async function postSignedWebhook(
    options: Parameters<FakeStripeGateway["buildSignedWebhookPayload"]>[0],
  ): Promise<{ status: number; eventId: string }> {
    const signed = fakeGateway.buildSignedWebhookPayload(options);
    createdWebhookEventIds.push(signed.eventId);
    const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signed.signature,
      },
      body: signed.payload,
    });
    return { status: res.status, eventId: signed.eventId };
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

    const clock = { now: () => currentNow };
    const checkoutDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      imageUrls: identityImageUrls,
      clock,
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
        stripeWebhookRouter: createStripeWebhookRouter(checkoutDeps),
        stripeTestSupportRouter: createStripeTestSupportRouter({
          deps: checkoutDeps,
          fakeGateway,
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

    const disabledDeps = {
      checkout: checkoutRepo,
      gateway: new DisabledPaymentGateway(),
      imageUrls: identityImageUrls,
      clock,
      logger: silentLogger,
    };
    const disabledApp = createApp(
      {
        ...env,
        stripe: { secretKey: null, webhookSecret: null, transport: "stripe" },
      },
      database.checkHealth,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        checkoutRouter: createCheckoutRouter({
          checkout: disabledDeps,
          tokens,
          proxySharedSecret: PROXY_SECRET,
          webAppUrl: WEB_APP_URL,
          trustedProxyHops: 1,
        }),
      },
    );
    await new Promise<void>((resolve) => {
      disabledServer = disabledApp.listen(0, "127.0.0.1", () => {
        const address = disabledServer.address() as AddressInfo;
        disabledBaseUrl = `http://127.0.0.1:${String(address.port)}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    currentNow = new Date("2026-12-01T10:00:00.000Z");
    fakeGateway.reset();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      disabledServer.close(() => {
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
    if (createdWebhookEventIds.length > 0) {
      await database.client.webhookEvent.deleteMany({
        where: { eventId: { in: createdWebhookEventIds } },
      });
    }

    await database.disconnect();
  });

  it("enforces auth, proxy secret, origin, email verification, disabled payments, owner isolation, admin checkout, and rate limits (AC-3, AC-16, AC-17)", async () => {
    const unverified = await createTestUser({ emailVerified: false });
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const admin = await createTestUser({ role: "ADMIN" });
    const product = await createTestProduct({
      title: "Auth Check Bear",
      stockQuantity: 5,
    });

    await seedCartItems(buyerA.user.id, [
      { productId: product.id, variantId: product.variantId, quantity: 1 },
    ]);
    await seedCartItems(admin.user.id, [
      { productId: product.id, variantId: product.variantId, quantity: 1 },
    ]);

    // Missing proxy secret -> 401
    const noSecret = await fetch(`${baseUrl}/api/checkout`, {
      headers: { cookie: `cp_access=${buyerA.accessToken}` },
    });
    expect(noSecret.status).toBe(401);

    // Missing session -> 401
    const noSession = await fetch(`${baseUrl}/api/checkout`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": nextIp(),
      },
    });
    expect(noSession.status).toBe(401);

    // Wrong origin on POST -> 403
    const badOrigin = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(
        buyerA.accessToken,
        nextIp(),
        "https://evil.example",
      ),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(badOrigin.status).toBe(403);

    // Invalid body -> 400 INVALID_CHECKOUT
    const badBody = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: { ...VALID_BD_ADDRESS, phone: "abc" },
        expectedTotal: 1670,
      }),
    });
    expect(badBody.status).toBe(400);
    expect(((await badBody.json()) as ErrorEnvelope).error.code).toBe(
      "INVALID_CHECKOUT",
    );

    // Disabled payments -> 503 PAYMENTS_DISABLED
    const disabledRes = await fetch(`${disabledBaseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(disabledRes.status).toBe(503);
    expect(((await disabledRes.json()) as ErrorEnvelope).error.code).toBe(
      "PAYMENTS_DISABLED",
    );

    // Unverified email -> 403 EMAIL_UNVERIFIED
    const unverifiedRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(unverified.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(unverifiedRes.status).toBe(403);
    expect(((await unverifiedRes.json()) as ErrorEnvelope).error.code).toBe(
      "EMAIL_UNVERIFIED",
    );

    // Admin may check out and buyerB gets 404 reading admin's order
    const adminCreate = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(admin.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(adminCreate.status).toBe(200);
    const adminOrder = (
      (await adminCreate.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    const foreignRead = await fetch(
      `${baseUrl}/api/checkout/orders/${adminOrder.orderNumber}`,
      { headers: authHeaders(buyerB.accessToken) },
    );
    expect(foreignRead.status).toBe(404);

    // 11th POST /api/checkout/orders in a minute -> 429 with Retry-After
    const rateBuyer = await createTestUser();
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) {
      const r = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(rateBuyer.accessToken, ip),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 170,
        }),
      });
      expect(r.status).toBe(422);
    }
    const eleventh = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(rateBuyer.accessToken, ip),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 170,
      }),
    });
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).toBeTruthy();
  });

  it("rate limits fake Stripe event test-support calls per user", async () => {
    const buyer = await createTestUser();
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) {
      const response = await fetch(
        `${baseUrl}/api/test-support/stripe/events`,
        {
          method: "POST",
          headers: authHeaders(buyer.accessToken, ip),
          body: JSON.stringify({}),
        },
      );
      expect(response.status).toBe(400);
    }
    const eleventh = await fetch(`${baseUrl}/api/test-support/stripe/events`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken, ip),
      body: JSON.stringify({}),
    });
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).toBeTruthy();
  });

  it("completes the full order, webhook confirmation, cart cleanup, prefill, and webhook safety checks (AC-4, AC-5, AC-8, AC-12)", async () => {
    const buyer = await createTestUser();
    const bear = await createTestProduct({
      title: "Happy Path Bear",
      priceBdt: 1800,
      priceUsd: 22,
      stockQuantity: 3,
    });
    const unpurchased = await createTestProduct({
      title: "Stay In Cart Scarf",
      priceBdt: 900,
      priceUsd: 11,
      stockQuantity: 2,
    });

    await seedCartItems(buyer.user.id, [
      { productId: bear.id, variantId: bear.variantId, quantity: 1 },
    ]);

    // Quote in USD for Canada -> International $20
    const usdQuoteRes = await fetch(
      `${baseUrl}/api/checkout?currency=USD&country=CA`,
      { headers: authHeaders(buyer.accessToken) },
    );
    expect(usdQuoteRes.status).toBe(200);
    const usdPayload = (
      (await usdQuoteRes.json()) as { data: CheckoutPayloadDto }
    ).data;
    expect(usdPayload.quote.shipping).toEqual({
      zoneName: "International",
      amount: 20,
    });
    expect(usdPayload.quote.total).toBe(42);

    // Create order in BDT for Bangladesh -> 1800 + 170 = 1970
    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        notes: "Gift wrap please",
        expectedTotal: 1970,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(created.orderNumber).toMatch(/^CP-261201-\d{4,}$/);
    expect(created.total).toBe(1970);

    // Stock decremented from 3 -> 2
    const variantAfterCreate =
      await database.client.productVariant.findUniqueOrThrow({
        where: { id: bear.variantId },
      });
    expect(variantAfterCreate.stockQuantity).toBe(2);

    // Add a second item to cart while pending to verify only purchased variant is deleted
    const cart = await database.client.cart.findUniqueOrThrow({
      where: { userId: buyer.user.id },
    });
    await database.client.cartItem.create({
      data: {
        cartId: cart.id,
        productId: unpurchased.id,
        variantId: unpurchased.variantId,
        quantity: 1,
      },
    });

    const dbOrder = await checkoutRepo.findOrderByNumber(created.orderNumber);
    const piId = requireDefined(
      dbOrder?.payments[0]?.providerReference,
      "created payment intent id",
    );

    // Bad webhook signature -> 400 and nothing written
    const badSig = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": "t=123,v1=invalid",
      },
      body: JSON.stringify({ id: "evt_bad", type: "payment_intent.succeeded" }),
    });
    expect(badSig.status).toBe(400);

    // Amount mismatch -> 200 with processedAt set, order remains PENDING_PAYMENT
    const mismatch = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piId,
      amountReceived: 999,
      currency: "BDT",
    });
    expect(mismatch.status).toBe(200);
    const mismatchEvt = await database.client.webhookEvent.findUniqueOrThrow({
      where: {
        provider_eventId: { provider: "STRIPE", eventId: mismatch.eventId },
      },
    });
    expect(mismatchEvt.processedAt).not.toBeNull();
    const stillPending = await checkoutRepo.findOrderByNumber(
      created.orderNumber,
    );
    expect(stillPending?.orderStatus).toBe("PENDING_PAYMENT");

    // Unknown event type -> 200 with processedAt set
    const unknown = await postSignedWebhook({
      type: "charge.dispute.created",
      providerReference: piId,
    });
    expect(unknown.status).toBe(200);
    const unknownEvt = await database.client.webhookEvent.findUniqueOrThrow({
      where: {
        provider_eventId: { provider: "STRIPE", eventId: unknown.eventId },
      },
    });
    expect(unknownEvt.processedAt).not.toBeNull();

    // Valid payment_intent.succeeded webhook confirms order and removes ONLY purchased cart line
    const succeeded = fakeGateway.buildSignedWebhookPayload({
      type: "payment_intent.succeeded",
      providerReference: piId,
      amountReceived: 197000,
      currency: "BDT",
    });
    createdWebhookEventIds.push(succeeded.eventId);

    const wh1 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": succeeded.signature,
      },
      body: succeeded.payload,
    });
    expect(wh1.status).toBe(200);

    // Repeat delivery of same event -> 200 no-op
    const wh2 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": succeeded.signature,
      },
      body: succeeded.payload,
    });
    expect(wh2.status).toBe(200);

    const confirmed = await checkoutRepo.findOrderByNumber(created.orderNumber);
    expect(confirmed?.orderStatus).toBe("CONFIRMED");
    expect(confirmed?.paymentStatus).toBe("PAID");
    expect(confirmed?.paidAt).not.toBeNull();
    expect(confirmed?.transactionId).toBe(piId);
    expect(confirmed?.payments[0]?.status).toBe("SUCCEEDED");

    const remainingCartItems = await database.client.cartItem.findMany({
      where: { cartId: cart.id },
    });
    expect(remainingCartItems.map((i) => i.variantId)).toEqual([
      unpurchased.variantId,
    ]);

    // Subsequent GET /api/checkout prefills address from confirmed order
    const nextCheckout = await fetch(`${baseUrl}/api/checkout`, {
      headers: authHeaders(buyer.accessToken),
    });
    const nextPayload = (
      (await nextCheckout.json()) as { data: CheckoutPayloadDto }
    ).data;
    expect(nextPayload.context.prefillAddress.streetAddress).toBe(
      VALID_BD_ADDRESS.streetAddress,
    );
  });

  it("handles two customers racing for the last ONE_OF_A_KIND piece so exactly one wins (AC-8, AC-9)", async () => {
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const ooak = await createTestProduct({
      title: "One of a Kind Shawl",
      productType: "ONE_OF_A_KIND",
      priceBdt: 3500,
      stockQuantity: 1,
    });

    await seedCartItems(buyerA.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);
    await seedCartItems(buyerB.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);

    const body = JSON.stringify({
      currency: "BDT",
      shippingAddress: VALID_BD_ADDRESS,
      expectedTotal: 3670,
    });

    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyerA.accessToken),
        body,
      }),
      fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyerB.accessToken),
        body,
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const loserRes = resA.status === 409 ? resA : resB;
    const loserBody = (await loserRes.json()) as ErrorEnvelope;
    expect(loserBody.error.code).toBe("CHECKOUT_CHANGED");
    const quote = loserBody.error.details?.["quote"] as CheckoutQuoteDto;
    expect(quote.blockers).toContain("CART_HAS_UNAVAILABLE_ITEMS");

    const variant = await database.client.productVariant.findUniqueOrThrow({
      where: { id: ooak.variantId },
    });
    expect(variant.stockQuantity).toBe(0);
  });

  it("detects price drift with 409 CHECKOUT_CHANGED and fresh quote without reserving stock (AC-9)", async () => {
    const buyer = await createTestUser();
    const item = await createTestProduct({
      title: "Price Drift Blanket",
      priceBdt: 2000,
      stockQuantity: 4,
    });
    await seedCartItems(buyer.user.id, [
      { productId: item.id, variantId: item.variantId, quantity: 1 },
    ]);

    // Admin raises price after quote
    await database.client.product.update({
      where: { id: item.id },
      data: { priceBdt: 2400 },
    });

    const res = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 2170,
      }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as ErrorEnvelope;
    expect(body.error.code).toBe("CHECKOUT_CHANGED");
    const quote = body.error.details?.["quote"] as CheckoutQuoteDto;
    expect(quote.total).toBe(2570);

    const variant = await database.client.productVariant.findUniqueOrThrow({
      where: { id: item.variantId },
    });
    expect(variant.stockQuantity).toBe(4);
  });

  it("returns 409 PAYMENT_IN_PROGRESS before CHECKOUT_CHANGED when an unavailable line also drifts the total (AC-8, AC-9)", async () => {
    const buyer = await createTestUser();
    const available = await createTestProduct({
      title: "Processing Drift Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: available.id, variantId: available.variantId, quantity: 1 },
    ]);

    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderDb = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "payment in progress drift order",
    );
    const payment = requireDefined(orderDb.payments[0], "payment row");
    fakeGateway.setIntentState(payment.providerReference, {
      status: "processing",
    });

    const soldOut = await createTestProduct({
      title: "Sold Out Drift Shawl",
      stockQuantity: 0,
    });
    await seedCartItems(buyer.user.id, [
      { productId: available.id, variantId: available.variantId, quantity: 1 },
      { productId: soldOut.id, variantId: soldOut.variantId, quantity: 1 },
    ]);

    const res = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 3170,
      }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as ErrorEnvelope;
    expect(body.error.code).toBe("PAYMENT_IN_PROGRESS");
    expect(body.error.details?.["orderNumber"]).toBe(orderDb.orderNumber);

    const afterRes = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after PAYMENT_IN_PROGRESS",
    );
    expect(afterRes.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterRes.payments[0]?.status).toBe("PENDING");
  });

  it("supports reuse, 0-payment crash recovery, Stripe-first replace, PAYMENT_IN_PROGRESS, amount_too_small, and decline retry on ONE_OF_A_KIND (AC-8, AC-10, AC-11)", async () => {
    const buyer = await createTestUser();
    const ooak = await createTestProduct({
      title: "Retry Doily",
      productType: "ONE_OF_A_KIND",
      priceBdt: 2500,
      priceUsd: 30,
      stockQuantity: 1,
    });
    await seedCartItems(buyer.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);

    // 1. amount_too_small from Stripe cancels order and releases stock (422)
    fakeGateway.setNextCreateError(new PaymentAmountTooSmallError());
    const smallRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 2670,
      }),
    });
    expect(smallRes.status).toBe(422);
    expect(((await smallRes.json()) as ErrorEnvelope).error.code).toBe(
      "AMOUNT_TOO_SMALL",
    );
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooak.variantId },
        })
      ).stockQuantity,
    ).toBe(1);

    // 2. Create real pending order -> stock drops to 0
    const firstRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        notes: "First note",
        expectedTotal: 2670,
      }),
    });
    expect(firstRes.status).toBe(200);
    const first = (
      (await firstRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const firstOrder = await checkoutRepo.findOrderByNumber(first.orderNumber);
    const firstPiId = requireDefined(
      firstOrder?.payments[0]?.providerReference,
      "first payment intent id",
    );

    // 3. Simulate card decline webhook
    await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: firstPiId,
      createdAt: new Date("2026-12-01T10:01:00.000Z"),
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
    });

    const declinedOrder = await checkoutRepo.findOrderByNumber(
      first.orderNumber,
    );
    expect(declinedOrder?.orderStatus).toBe("PENDING_PAYMENT");
    expect(declinedOrder?.payments[0]?.status).toBe("FAILED");
    expect(declinedOrder?.payments[0]?.failureCode).toBe("card_declined");

    // 4. Quoting credits buyer's own pending reservation on the ONE_OF_A_KIND item
    const requoteRes = await fetch(
      `${baseUrl}/api/checkout?currency=BDT&country=BD`,
      {
        headers: authHeaders(buyer.accessToken),
      },
    );
    const requote = ((await requoteRes.json()) as { data: CheckoutPayloadDto })
      .data;
    expect(requote.quote.lines[0]?.status).toBe("OK");
    expect(requote.quote.blockers).toEqual([]);

    // 5. Pressing Pay again at t+5m reuses same order & PI, clears failureCode, ignores stale failure webhook
    currentNow = new Date("2026-12-01T10:05:00.000Z");
    const reuseRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        notes: "Updated note",
        expectedTotal: 2670,
      }),
    });
    expect(reuseRes.status).toBe(200);
    const reused = (
      (await reuseRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(reused.orderNumber).toBe(first.orderNumber);
    expect(reused.clientSecret).toBe(first.clientSecret);

    const afterReuse = await checkoutRepo.findOrderByNumber(first.orderNumber);
    expect(afterReuse?.notes).toBe("Updated note");
    expect(afterReuse?.payments[0]?.status).toBe("PENDING");
    expect(afterReuse?.payments[0]?.failureCode).toBeNull();

    // Older failure webhook (10:02 < lastStripeEventCreatedAt 10:05) is ignored!
    await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: firstPiId,
      createdAt: new Date("2026-12-01T10:02:00.000Z"),
      failureCode: "stale_error",
      failureMessage: "Old decline",
    });
    const stillClean = await checkoutRepo.findOrderByNumber(first.orderNumber);
    expect(stillClean?.payments[0]?.status).toBe("PENDING");
    expect(stillClean?.payments[0]?.failureCode).toBeNull();

    // 6. If PaymentIntent is processing, returns 409 PAYMENT_IN_PROGRESS
    fakeGateway.setIntentState(firstPiId, { status: "processing" });
    const inProgressRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 2670,
      }),
    });
    expect(inProgressRes.status).toBe(409);
    const inProgressErr = (await inProgressRes.json()) as ErrorEnvelope;
    expect(inProgressErr.error.code).toBe("PAYMENT_IN_PROGRESS");
    expect(inProgressErr.error.details?.["orderNumber"]).toBe(
      first.orderNumber,
    );

    // 7. Changing country triggers Stripe-first replace; transient cancel error returns 502 without touching DB
    fakeGateway.setIntentState(firstPiId, {
      status: "requires_payment_method",
    });
    fakeGateway.setNextCancelError(new PaymentProviderError());
    const failedReplace = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "USD",
        shippingAddress: VALID_CA_ADDRESS,
        expectedTotal: 50,
      }),
    });
    expect(failedReplace.status).toBe(502);
    expect(
      (await checkoutRepo.findOrderByNumber(first.orderNumber))?.orderStatus,
    ).toBe("PENDING_PAYMENT");

    // Now replace succeeds cleanly: old PI cancelled, old order REPLACED, stock still 0 (released + reserved)
    const replacedRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "USD",
        shippingAddress: VALID_CA_ADDRESS,
        expectedTotal: 50,
      }),
    });
    expect(replacedRes.status).toBe(200);
    const replaced = (
      (await replacedRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(replaced.orderNumber).not.toBe(first.orderNumber);
    expect(fakeGateway.getIntent(firstPiId)?.status).toBe("canceled");

    const oldOrderAfterReplace = await checkoutRepo.findOrderByNumber(
      first.orderNumber,
    );
    expect(oldOrderAfterReplace?.orderStatus).toBe("CANCELLED");
    expect(oldOrderAfterReplace?.cancelReason).toBe("REPLACED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooak.variantId },
        })
      ).stockQuantity,
    ).toBe(0);

    // 8. Simulate 0-Payment-row crash recovery on replaced order
    const replacedOrder = requireDefined(
      await checkoutRepo.findOrderByNumber(replaced.orderNumber),
      "replaced order",
    );
    await database.client.payment.deleteMany({
      where: { orderId: replacedOrder.id },
    });
    const recoveredRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "USD",
        shippingAddress: VALID_CA_ADDRESS,
        expectedTotal: 50,
      }),
    });
    expect(recoveredRes.status).toBe(200);
    const recovered = (
      (await recoveredRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(recovered.orderNumber).toBe(replaced.orderNumber);
    const afterRecovery = await checkoutRepo.findOrderByNumber(
      replaced.orderNumber,
    );
    expect(afterRecovery?.payments).toHaveLength(1);
  });

  it("handles parallel expiry sweeps, processing deferral, canceled webhook, late success recovery/refunds, and full reconcile (AC-13, AC-14, AC-15)", async () => {
    const buyerA = await createTestUser();
    const buyerB = await createTestUser();
    const pieceA = await createTestProduct({
      title: "Sweep Piece A",
      stockQuantity: 2,
    });
    const pieceB = await createTestProduct({
      title: "Processing Piece B",
      stockQuantity: 2,
    });

    await seedCartItems(buyerA.user.id, [
      { productId: pieceA.id, variantId: pieceA.variantId, quantity: 1 },
    ]);
    await seedCartItems(buyerB.user.id, [
      { productId: pieceB.id, variantId: pieceB.variantId, quantity: 1 },
    ]);

    const orderARes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderA = (
      (await orderARes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbA = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA.orderNumber),
      "order A",
    );
    const piA = requireDefined(
      dbA.payments[0]?.providerReference,
      "order A payment intent id",
    );

    const orderBRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderB = (
      (await orderBRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbB = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB.orderNumber),
      "order B",
    );
    const piB = requireDefined(
      dbB.payments[0]?.providerReference,
      "order B payment intent id",
    );
    fakeGateway.setIntentState(piB, { status: "processing" });

    // Advance 31 minutes and run TWO sweeps in parallel: pieceA releases ONCE (1 -> 2), orderB defers +5m
    currentNow = new Date("2026-12-01T10:31:00.000Z");
    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };

    await Promise.all([
      expireStaleOrdersBatch(sweepDeps),
      expireStaleOrdersBatch(sweepDeps),
    ]);

    const afterSweepA = await checkoutRepo.findOrderByNumber(
      orderA.orderNumber,
    );
    expect(afterSweepA?.orderStatus).toBe("CANCELLED");
    expect(afterSweepA?.cancelReason).toBe("EXPIRED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceA.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    const afterSweepB = await checkoutRepo.findOrderByNumber(
      orderB.orderNumber,
    );
    expect(afterSweepB?.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterSweepB?.expiresAt?.toISOString()).toBe(
      "2026-12-01T10:36:00.000Z",
    );

    // Late success on EXPIRED orderA while stock is available -> re-reserves stock & confirms!
    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piA,
      amountReceived: 167000,
      currency: "BDT",
    });
    const resurrectedA = await checkoutRepo.findOrderByNumber(
      orderA.orderNumber,
    );
    expect(resurrectedA?.orderStatus).toBe("CONFIRMED");
    expect(resurrectedA?.paymentStatus).toBe("PAID");
    expect(resurrectedA?.cancelReason).toBeNull();
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceA.variantId },
        })
      ).stockQuantity,
    ).toBe(1);

    // Late success on EXPIRED order when stock is gone -> refunds (REFUNDED) & retry is a no-op
    const ooakBuyer = await createTestUser();
    const ooak = await createTestProduct({
      title: "Sold Out Late Piece",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(ooakBuyer.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);
    const ooakRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(ooakBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const ooakOrder = (
      (await ooakRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const ooakDb = requireDefined(
      await checkoutRepo.findOrderByNumber(ooakOrder.orderNumber),
      "ooak order",
    );
    const ooakPi = requireDefined(
      ooakDb.payments[0]?.providerReference,
      "ooak payment intent id",
    );

    // Expire it and have someone else buy the last stock (stock -> 0)
    currentNow = new Date("2026-12-01T11:10:00.000Z");
    await expireStaleOrdersBatch(sweepDeps);
    await database.client.productVariant.update({
      where: { id: ooak.variantId },
      data: { stockQuantity: 0 },
    });

    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: ooakPi,
      amountReceived: 167000,
      currency: "BDT",
    });
    const refundedOrder = await checkoutRepo.findOrderByNumber(
      ooakOrder.orderNumber,
    );
    expect(refundedOrder?.orderStatus).toBe("CANCELLED");
    expect(refundedOrder?.paymentStatus).toBe("REFUNDED");
    expect(fakeGateway.getRefunds().map((r) => r.idempotencyKey)).toContain(
      `refund:${ooakPi}`,
    );

    // Even if stock comes back and a duplicate event arrives, REFUNDED order stays REFUNDED (no-op)
    await database.client.productVariant.update({
      where: { id: ooak.variantId },
      data: { stockQuantity: 1 },
    });
    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: ooakPi,
      amountReceived: 167000,
      currency: "BDT",
    });
    const stillRefunded = await checkoutRepo.findOrderByNumber(
      ooakOrder.orderNumber,
    );
    expect(stillRefunded?.orderStatus).toBe("CANCELLED");
    expect(stillRefunded?.paymentStatus).toBe("REFUNDED");

    // Late success on a REPLACED order ALWAYS refunds even when stock is plentiful
    const replBuyer = await createTestUser();
    const plenty = await createTestProduct({
      title: "Plenty Piece",
      stockQuantity: 10,
    });
    await seedCartItems(replBuyer.user.id, [
      { productId: plenty.id, variantId: plenty.variantId, quantity: 1 },
    ]);
    const r1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(replBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const r1Data = (
      (await r1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const r1Order = requireDefined(
      await checkoutRepo.findOrderByNumber(r1Data.orderNumber),
      "replaced source order",
    );
    const r1Pi = requireDefined(
      r1Order.payments[0]?.providerReference,
      "replaced source payment intent id",
    );

    await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(replBuyer.accessToken),
      body: JSON.stringify({
        currency: "USD",
        shippingAddress: VALID_CA_ADDRESS,
        expectedTotal: 38,
      }),
    });

    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: r1Pi,
      amountReceived: 167000,
      currency: "BDT",
    });
    const replacedLate = await checkoutRepo.findOrderByNumber(
      r1Data.orderNumber,
    );
    expect(replacedLate?.orderStatus).toBe("CANCELLED");
    expect(replacedLate?.cancelReason).toBe("REPLACED");
    expect(replacedLate?.paymentStatus).toBe("REFUNDED");
    expect(fakeGateway.getRefunds().map((r) => r.idempotencyKey)).toContain(
      `refund:${r1Pi}`,
    );

    // Full reconcile on GET /api/checkout/orders/:orderNumber (requires_payment_method -> FAILED, then succeeded -> CONFIRMED)
    const recBuyer = await createTestUser();
    await seedCartItems(recBuyer.user.id, [
      { productId: plenty.id, variantId: plenty.variantId, quantity: 1 },
    ]);
    const recCreate = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(recBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const recOrder = (
      (await recCreate.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const recOrderDb = requireDefined(
      await checkoutRepo.findOrderByNumber(recOrder.orderNumber),
      "reconcile order",
    );
    const recPi = requireDefined(
      recOrderDb.payments[0]?.providerReference,
      "reconcile payment intent id",
    );

    fakeGateway.setIntentState(recPi, {
      status: "requires_payment_method",
      lastPaymentError: {
        code: "insufficient_funds",
        message: "Insufficient funds.",
        chargeId: null,
        fingerprint: null,
      },
    });
    const statusFailRes = await fetch(
      `${baseUrl}/api/checkout/orders/${recOrder.orderNumber}`,
      { headers: authHeaders(recBuyer.accessToken) },
    );
    const statusFail = (
      (await statusFailRes.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(statusFail.orderStatus).toBe("PENDING_PAYMENT");
    expect(statusFail.lastPaymentFailure).toEqual({
      code: "insufficient_funds",
      message: "Insufficient funds.",
    });

    fakeGateway.setIntentState(recPi, {
      status: "succeeded",
      amountReceived: 167000,
      lastPaymentError: null,
    });
    const statusOkRes = await fetch(
      `${baseUrl}/api/checkout/orders/${recOrder.orderNumber}`,
      { headers: authHeaders(recBuyer.accessToken) },
    );
    const statusOk = (
      (await statusOkRes.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(statusOk.orderStatus).toBe("CONFIRMED");
    expect(statusOk.paymentStatus).toBe("PAID");
    expect(statusOk.lastPaymentFailure).toBeNull();
  });

  it("enforces canonical fingerprint reuse, server owned snapshot, prefill skipping REPLACED orders, country precedence, and secret/PII free logs (AC-4, AC-5, AC-8, AC-10, AC-16)", async () => {
    recordedLogs.length = 0;

    const buyer = await createTestUser();
    const piece = await createTestProduct({
      title: "Snapshot Blanket",
      priceBdt: 2000,
      priceUsd: 24,
      stockQuantity: 4,
    });
    await seedCartItems(buyer.user.id, [
      { productId: piece.id, variantId: piece.variantId, quantity: 1 },
    ]);

    // 1. Create order with spoofed countryName (must be ignored in favor of server COUNTRIES lookup)
    const create1Res = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          countryName: "Spoofed Republic",
        },
        notes: "Initial note",
        expectedTotal: 2170,
      }),
    });
    expect(create1Res.status).toBe(200);
    const created1 = (
      (await create1Res.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    // 2. Submit second request with varied casing, spaces, compact phone, updated notes, and spoofed countryName
    const create2Res = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          fullName: "  nadia rahman  ",
          phone: "+8801711000000",
          streetAddress: "  HOUSE 12, ROAD 4, DHANMONDI  ",
          city: " dhaka ",
          stateDivision: "DHAKA",
          postalCode: " 1205 ",
          countryCode: "BD",
          countryName: "Another Fake Country",
        },
        notes: "Updated note after retry",
        expectedTotal: 2170,
      }),
    });
    expect(create2Res.status).toBe(200);
    const created2 = (
      (await create2Res.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(created2.orderNumber).toBe(created1.orderNumber);
    expect(created2.clientSecret).toBe(created1.clientSecret);

    // Inspect persisted DB order, items, and payments: server snapshot & zero stored clientSecret
    const dbOrder = await database.client.order.findUniqueOrThrow({
      where: { orderNumber: created1.orderNumber },
      include: { items: true, payments: true },
    });
    expect(dbOrder.notes).toBe("Updated note after retry");
    expect(dbOrder.shippingAddress).toMatchObject({
      countryCode: "BD",
      countryName: "Bangladesh",
    });
    expect(dbOrder.billingAddress).toEqual(dbOrder.shippingAddress);
    expect(dbOrder.items.every((item) => !item.isDigital)).toBe(true);
    expect(JSON.stringify(dbOrder)).not.toContain(created1.clientSecret);

    // Confirm order via webhook so it becomes the latest non-REPLACED order
    const piId = requireDefined(
      dbOrder.payments[0]?.providerReference,
      "snapshot payment intent id",
    );
    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piId,
      amountReceived: 217000,
      currency: "BDT",
    });

    // 3. Create a newer order in Canada, then replace it so the newer order is CANCELLED(REPLACED)
    await seedCartItems(buyer.user.id, [
      { productId: piece.id, variantId: piece.variantId, quantity: 1 },
    ]);
    const caOrderRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "USD",
        shippingAddress: VALID_CA_ADDRESS,
        expectedTotal: 44,
      }),
    });
    expect(caOrderRes.status).toBe(200);
    const caOrder = (
      (await caOrderRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    // Mark the CA order REPLACED at a newer timestamp than the confirmed BD order
    await database.client.order.update({
      where: { orderNumber: caOrder.orderNumber },
      data: {
        orderStatus: "CANCELLED",
        cancelReason: "REPLACED",
        cancelledAt: new Date("2026-12-01T10:15:00.000Z"),
        createdAt: new Date("2026-12-01T10:15:00.000Z"),
      },
    });

    // Prefill must skip the newer REPLACED Canada order and return the earlier confirmed Bangladesh order
    const prefillRes = await fetch(`${baseUrl}/api/checkout`, {
      headers: authHeaders(buyer.accessToken),
    });
    expect(prefillRes.status).toBe(200);
    const prefillPayload = (
      (await prefillRes.json()) as { data: CheckoutPayloadDto }
    ).data;
    expect(prefillPayload.context.prefillAddress.streetAddress).toBe(
      VALID_BD_ADDRESS.streetAddress,
    );
    expect(prefillPayload.quote.countryCode).toBe("BD");

    // Explicit country query param overrides prefillAddress.countryCode
    const explicitCountryRes = await fetch(
      `${baseUrl}/api/checkout?country=GB`,
      { headers: authHeaders(buyer.accessToken) },
    );
    const explicitCountry = (
      (await explicitCountryRes.json()) as { data: CheckoutPayloadDto }
    ).data;
    expect(explicitCountry.quote.countryCode).toBe("GB");
    expect(explicitCountry.quote.shipping?.zoneName).toBe("International");

    // 4. Verify structured logs never include clientSecret, street address, or phone number
    const serializedLogs = JSON.stringify(recordedLogs);
    expect(recordedLogs.length).toBeGreaterThan(0);
    expect(serializedLogs).not.toContain(created1.clientSecret);
    expect(serializedLogs).not.toContain("_secret_");
    expect(serializedLogs).not.toContain(VALID_BD_ADDRESS.streetAddress);
    expect(serializedLogs).not.toContain(VALID_BD_ADDRESS.phone);
    expect(serializedLogs).not.toContain(VALID_CA_ADDRESS.streetAddress);
    expect(serializedLogs).not.toContain(VALID_CA_ADDRESS.phone);
  });

  it("prevents concurrent late success refund race and recovers safely after transient refund failure (AC-14)", async () => {
    const buyer = await createTestUser();
    const ooak = await createTestProduct({
      title: "Concurrent Late Refund Piece",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyer.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);

    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbOrder = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "late race order",
    );
    const piId = requireDefined(
      dbOrder.payments[0]?.providerReference,
      "late race payment intent",
    );

    // Expire order and deplete stock so the first late-success webhook must refund
    currentNow = new Date("2026-12-01T10:31:00.000Z");
    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };
    await expireStaleOrdersBatch(sweepDeps);
    await database.client.productVariant.update({
      where: { id: ooak.variantId },
      data: { stockQuantity: 0 },
    });

    // Block delivery 1 inside refundPaymentIntent while stock becomes available and delivery 2 runs
    let refundEnteredResolve!: () => void;
    const refundEntered = new Promise<void>((resolve) => {
      refundEnteredResolve = resolve;
    });
    let releaseRefundResolve!: () => void;
    const releaseRefund = new Promise<void>((resolve) => {
      releaseRefundResolve = resolve;
    });

    let interceptedOnce = false;
    fakeGateway.setRefundInterceptor(async (_ref, _key, defaultRefund) => {
      if (!interceptedOnce) {
        interceptedOnce = true;
        refundEnteredResolve();
        await releaseRefund;
      }
      return defaultRefund();
    });

    const eventId = `evt_race_late_${randomUUID().slice(0, 8)}`;
    const delivery1 = postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piId,
      eventId,
      amountReceived: 167000,
      currency: "BDT",
    });

    await refundEntered;

    // Stock becomes available again while delivery 1's Stripe refund is in flight!
    await database.client.productVariant.update({
      where: { id: ooak.variantId },
      data: { stockQuantity: 1 },
    });

    // Duplicate delivery of the same unprocessed event runs while delivery 1 is still blocked
    const res2 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piId,
      eventId,
      amountReceived: 167000,
      currency: "BDT",
    });

    releaseRefundResolve();
    const res1 = await delivery1;
    fakeGateway.setRefundInterceptor(null);

    expect(res1.status).toBe(200);
    // A duplicate that arrives while the first delivery is still in flight is
    // answered 500 so Stripe retries after the grace window instead of treating
    // the event as delivered.
    expect(res2.status).toBe(500);

    const finalOrder = await checkoutRepo.findOrderByNumber(
      created.orderNumber,
    );
    expect(finalOrder?.orderStatus).toBe("CANCELLED");
    expect(finalOrder?.paymentStatus).toBe("REFUNDED");
    expect(finalOrder?.payments[0]?.status).toBe("SUCCEEDED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooak.variantId },
        })
      ).stockQuantity,
    ).toBe(1);
    expect(
      fakeGateway
        .getRefunds()
        .filter((r) => r.idempotencyKey === `refund:${piId}`),
    ).toHaveLength(1);
    expect(
      recordedLogs.some(
        (entry) =>
          entry.event === "checkout.webhook_in_progress_ignored" &&
          entry.fields["eventId"] === eventId,
      ),
    ).toBe(true);

    // Transient refund error recovery: first delivery claims refund then Stripe fails (500);
    // even if stock returns before Stripe retries, retry MUST resume refund and never confirm.
    const buyer2 = await createTestUser();
    const ooak2 = await createTestProduct({
      title: "Refund Retry Recovery Piece",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyer2.user.id, [
      { productId: ooak2.id, variantId: ooak2.variantId, quantity: 1 },
    ]);
    const create2Res = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer2.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const created2 = (
      (await create2Res.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbOrder2 = requireDefined(
      await checkoutRepo.findOrderByNumber(created2.orderNumber),
      "refund retry order",
    );
    const pi2 = requireDefined(
      dbOrder2.payments[0]?.providerReference,
      "refund retry payment intent",
    );

    currentNow = new Date("2026-12-01T11:05:00.000Z");
    await expireStaleOrdersBatch(sweepDeps);
    await database.client.productVariant.update({
      where: { id: ooak2.variantId },
      data: { stockQuantity: 0 },
    });

    fakeGateway.setNextRefundError(new PaymentProviderError("Stripe timeout"));
    const retryEvtId = `evt_refund_retry_${randomUUID().slice(0, 8)}`;
    const failedDelivery = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: pi2,
      eventId: retryEvtId,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(failedDelivery.status).toBe(500);

    // Stock becomes available before Stripe retries the webhook
    await database.client.productVariant.update({
      where: { id: ooak2.variantId },
      data: { stockQuantity: 1 },
    });
    currentNow = new Date(currentNow.getTime() + 2 * 60 * 1000);
    const retryDelivery = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: pi2,
      eventId: retryEvtId,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(retryDelivery.status).toBe(200);

    const recoveredOrder = await checkoutRepo.findOrderByNumber(
      created2.orderNumber,
    );
    expect(recoveredOrder?.orderStatus).toBe("CANCELLED");
    expect(recoveredOrder?.paymentStatus).toBe("REFUNDED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooak2.variantId },
        })
      ).stockQuantity,
    ).toBe(1);
  });

  it("treats a recently claimed unprocessed webhook event as in progress until the grace window passes", async () => {
    const eventId = `evt_claim_${randomUUID().slice(0, 8)}`;
    createdWebhookEventIds.push(eventId);

    const first = await checkoutRepo.claimWebhookEvent({
      eventId,
      type: "charge.dispute.created",
      now: currentNow,
    });
    expect(first.status).toBe("CLAIMED");
    if (first.status !== "CLAIMED") {
      throw new Error("Expected first delivery to claim the event");
    }

    const duplicate = await checkoutRepo.claimWebhookEvent({
      eventId,
      type: "charge.dispute.created",
      now: new Date(currentNow.getTime() + 1_000),
    });
    expect(duplicate).toEqual({ status: "IN_PROGRESS" });

    const retry = await checkoutRepo.claimWebhookEvent({
      eventId,
      type: "charge.dispute.created",
      now: new Date(
        currentNow.getTime() + WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS + 1,
      ),
    });
    expect(retry).toEqual({ status: "RETRY_UNPROCESSED", id: first.id });

    await checkoutRepo.markWebhookEventProcessed(first.id, currentNow);
    const done = await checkoutRepo.claimWebhookEvent({
      eventId,
      type: "charge.dispute.created",
      now: new Date(
        currentNow.getTime() + WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS + 1,
      ),
    });
    expect(done).toEqual({ status: "ALREADY_PROCESSED" });
  });

  it("keeps reuse atomic when racing payment_intent.succeeded or payment_intent.canceled webhooks (AC-10, AC-12)", async () => {
    // 1. Reuse racing payment_intent.succeeded must never reset SUCCEEDED back to PENDING
    const buyerOk = await createTestUser();
    const pieceOk = await createTestProduct({
      title: "Reuse Race Succeeded Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerOk.user.id, [
      { productId: pieceOk.id, variantId: pieceOk.variantId, quantity: 1 },
    ]);

    const firstRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerOk.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(firstRes.status).toBe(200);
    const first = (
      (await firstRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const firstDb = requireDefined(
      await checkoutRepo.findOrderByNumber(first.orderNumber),
      "reuse race ok order",
    );
    const firstPi = requireDefined(
      firstDb.payments[0]?.providerReference,
      "reuse race ok intent",
    );

    // Snapshot pre-webhook requires_payment_method, deliver succeeded webhook while retrieve is in flight
    fakeGateway.setRetrieveInterceptor(async (_ref, defaultRetrieve) => {
      const preWebhookSnapshot = await defaultRetrieve();
      fakeGateway.setRetrieveInterceptor(null);
      await postSignedWebhook({
        type: "payment_intent.succeeded",
        providerReference: firstPi,
        amountReceived: 167000,
        currency: "BDT",
      });
      return preWebhookSnapshot;
    });

    const racedReuseOk = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerOk.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(racedReuseOk.status).toBe(409);
    const racedErrOk = (await racedReuseOk.json()) as ErrorEnvelope;
    expect(racedErrOk.error.code).toBe("PAYMENT_IN_PROGRESS");
    expect(racedErrOk.error.details?.["orderNumber"]).toBe(first.orderNumber);

    const afterRaceOk = await checkoutRepo.findOrderByNumber(first.orderNumber);
    expect(afterRaceOk?.orderStatus).toBe("CONFIRMED");
    expect(afterRaceOk?.paymentStatus).toBe("PAID");
    expect(afterRaceOk?.payments[0]?.status).toBe("SUCCEEDED");

    // 2. Reuse racing payment_intent.canceled must never reset CANCELLED payment back to PENDING
    const buyerCancel = await createTestUser();
    const pieceCancel = await createTestProduct({
      title: "Reuse Race Canceled Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerCancel.user.id, [
      {
        productId: pieceCancel.id,
        variantId: pieceCancel.variantId,
        quantity: 1,
      },
    ]);

    const cancelInitRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerCancel.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const cancelInit = (
      (await cancelInitRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const cancelDb = requireDefined(
      await checkoutRepo.findOrderByNumber(cancelInit.orderNumber),
      "reuse race cancel order",
    );
    const cancelPi = requireDefined(
      cancelDb.payments[0]?.providerReference,
      "reuse race cancel intent",
    );

    fakeGateway.setRetrieveInterceptor(async (_ref, defaultRetrieve) => {
      const preWebhookSnapshot = await defaultRetrieve();
      fakeGateway.setRetrieveInterceptor(null);
      await postSignedWebhook({
        type: "payment_intent.canceled",
        providerReference: cancelPi,
      });
      return preWebhookSnapshot;
    });

    const racedReuseCancel = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerCancel.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(racedReuseCancel.status).toBe(409);
    expect(((await racedReuseCancel.json()) as ErrorEnvelope).error.code).toBe(
      "CHECKOUT_CHANGED",
    );

    const afterRaceCancel = await checkoutRepo.findOrderByNumber(
      cancelInit.orderNumber,
    );
    expect(afterRaceCancel?.orderStatus).toBe("CANCELLED");
    expect(afterRaceCancel?.cancelReason).toBe("PAYMENT_FAILED");
    expect(afterRaceCancel?.payments[0]?.status).toBe("CANCELLED");
  });

  it("expires processing orders past the 24-hour cap and prevents >50 failing orders from starving newer expired orders (AC-13)", async () => {
    // 1. Processing order past createdAt + 24 hours must expire and release stock
    const buyerCap = await createTestUser();
    const pieceCap = await createTestProduct({
      title: "24h Cap Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerCap.user.id, [
      { productId: pieceCap.id, variantId: pieceCap.variantId, quantity: 1 },
    ]);

    const capCreate = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerCap.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const capOrder = (
      (await capCreate.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const capDb = requireDefined(
      await checkoutRepo.findOrderByNumber(capOrder.orderNumber),
      "24h cap order",
    );
    const capPi = requireDefined(
      capDb.payments[0]?.providerReference,
      "24h cap intent",
    );
    fakeGateway.setIntentState(capPi, { status: "processing" });

    // Advance past 24 hours from order creation
    currentNow = new Date(
      capDb.createdAt.getTime() + 24 * 60 * 60 * 1000 + 60_000,
    );
    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };

    const capSummary = await expireStaleOrdersBatch(sweepDeps);
    expect(capSummary.expired).toBeGreaterThanOrEqual(1);

    const afterCap = await checkoutRepo.findOrderByNumber(capOrder.orderNumber);
    expect(afterCap?.orderStatus).toBe("CANCELLED");
    expect(afterCap?.cancelReason).toBe("EXPIRED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceCap.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    // 2. 52 expired orders: 51 persistently failing retrieves + 1 newer healthy order
    const starvPiece = await createTestProduct({
      title: "Starvation Test Piece",
      stockQuantity: 60,
    });
    const baseTime = new Date("2026-12-03T10:00:00.000Z");

    for (let i = 0; i < 51; i += 1) {
      currentNow = new Date(baseTime.getTime() + i * 1_000);
      const u = await createTestUser();
      await seedCartItems(u.user.id, [
        {
          productId: starvPiece.id,
          variantId: starvPiece.variantId,
          quantity: 1,
        },
      ]);
      const res = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(u.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });
      const created = (
        (await res.json()) as { data: CheckoutOrderCreateResponseDto }
      ).data;
      const db = requireDefined(
        await checkoutRepo.findOrderByNumber(created.orderNumber),
        `failing order ${String(i)}`,
      );
      const pi = requireDefined(
        db.payments[0]?.providerReference,
        `failing intent ${String(i)}`,
      );
      fakeGateway.setRetrieveErrorForIntent(
        pi,
        new PaymentProviderError("Persistent Stripe 500"),
      );
    }

    currentNow = new Date(baseTime.getTime() + 55 * 1_000);
    const healthyBuyer = await createTestUser();
    await seedCartItems(healthyBuyer.user.id, [
      {
        productId: starvPiece.id,
        variantId: starvPiece.variantId,
        quantity: 1,
      },
    ]);
    const healthyRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(healthyBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const healthyOrder = (
      (await healthyRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    // Advance 35 minutes so all 52 orders are expired; run two sweeps of 50
    currentNow = new Date(baseTime.getTime() + 35 * 60 * 1000);
    const sweep1 = await expireStaleOrdersBatch(sweepDeps, 50);
    expect(sweep1.failed).toBe(50);

    currentNow = new Date(baseTime.getTime() + 36 * 60 * 1000);
    const sweep2 = await expireStaleOrdersBatch(sweepDeps, 50);
    expect(sweep2.expired).toBe(1);

    const healthyAfter = await checkoutRepo.findOrderByNumber(
      healthyOrder.orderNumber,
    );
    expect(healthyAfter?.orderStatus).toBe("CANCELLED");
    expect(healthyAfter?.cancelReason).toBe("EXPIRED");
  });

  it("handles signed payment_intent.canceled before/after expiry, status-read canceled reconcile, and full ONE_OF_A_KIND decline->reuse->succeeded flow (AC-11, AC-13, AC-15, AC-19)", async () => {
    // 1. Signed payment_intent.canceled BEFORE expiresAt -> PAYMENT_FAILED + stock released
    const buyerBefore = await createTestUser();
    const pieceBefore = await createTestProduct({
      title: "Cancel Before Expiry Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerBefore.user.id, [
      {
        productId: pieceBefore.id,
        variantId: pieceBefore.variantId,
        quantity: 1,
      },
    ]);
    const beforeRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerBefore.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const beforeOrder = (
      (await beforeRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const beforeDb = requireDefined(
      await checkoutRepo.findOrderByNumber(beforeOrder.orderNumber),
      "cancel before order",
    );
    const beforePi = requireDefined(
      beforeDb.payments[0]?.providerReference,
      "cancel before intent",
    );

    const cancelBeforeHook = await postSignedWebhook({
      type: "payment_intent.canceled",
      providerReference: beforePi,
    });
    expect(cancelBeforeHook.status).toBe(200);
    const afterCancelBefore = await checkoutRepo.findOrderByNumber(
      beforeOrder.orderNumber,
    );
    expect(afterCancelBefore?.orderStatus).toBe("CANCELLED");
    expect(afterCancelBefore?.cancelReason).toBe("PAYMENT_FAILED");
    expect(afterCancelBefore?.payments[0]?.status).toBe("CANCELLED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceBefore.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    // 2. Signed payment_intent.canceled AFTER expiresAt -> EXPIRED + stock released
    const buyerAfter = await createTestUser();
    const pieceAfter = await createTestProduct({
      title: "Cancel After Expiry Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerAfter.user.id, [
      {
        productId: pieceAfter.id,
        variantId: pieceAfter.variantId,
        quantity: 1,
      },
    ]);
    const afterRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerAfter.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const afterOrder = (
      (await afterRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const afterDb = requireDefined(
      await checkoutRepo.findOrderByNumber(afterOrder.orderNumber),
      "cancel after order",
    );
    const afterPi = requireDefined(
      afterDb.payments[0]?.providerReference,
      "cancel after intent",
    );

    currentNow = new Date("2026-12-01T10:35:00.000Z");
    const cancelAfterHook = await postSignedWebhook({
      type: "payment_intent.canceled",
      providerReference: afterPi,
    });
    expect(cancelAfterHook.status).toBe(200);
    const afterCancelExpired = await checkoutRepo.findOrderByNumber(
      afterOrder.orderNumber,
    );
    expect(afterCancelExpired?.orderStatus).toBe("CANCELLED");
    expect(afterCancelExpired?.cancelReason).toBe("EXPIRED");
    expect(afterCancelExpired?.payments[0]?.status).toBe("CANCELLED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceAfter.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    // 3. Status read reconcile when Stripe PaymentIntent is canceled (no webhook sent)
    const buyerRec = await createTestUser();
    const pieceRec = await createTestProduct({
      title: "Reconcile Canceled Piece",
      stockQuantity: 2,
    });
    await seedCartItems(buyerRec.user.id, [
      {
        productId: pieceRec.id,
        variantId: pieceRec.variantId,
        quantity: 1,
      },
    ]);
    const recRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerRec.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const recOrder = (
      (await recRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const recDb = requireDefined(
      await checkoutRepo.findOrderByNumber(recOrder.orderNumber),
      "reconcile cancel order",
    );
    const recPi = requireDefined(
      recDb.payments[0]?.providerReference,
      "reconcile cancel intent",
    );
    fakeGateway.setIntentState(recPi, { status: "canceled" });

    const statusCanceledRes = await fetch(
      `${baseUrl}/api/checkout/orders/${recOrder.orderNumber}`,
      { headers: authHeaders(buyerRec.accessToken) },
    );
    expect(statusCanceledRes.status).toBe(200);
    const statusCanceled = (
      (await statusCanceledRes.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(statusCanceled.orderStatus).toBe("CANCELLED");
    expect(statusCanceled.cancelReason).toBe("PAYMENT_FAILED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceRec.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    // 4. Full ONE_OF_A_KIND decline -> reuse -> payment_intent.succeeded flow
    const ooakBuyer = await createTestUser();
    const ooakPiece = await createTestProduct({
      title: "OOAK Retry To Success Tapestry",
      productType: "ONE_OF_A_KIND",
      priceBdt: 2500,
      priceUsd: 30,
      stockQuantity: 1,
    });
    await seedCartItems(ooakBuyer.user.id, [
      {
        productId: ooakPiece.id,
        variantId: ooakPiece.variantId,
        quantity: 1,
      },
    ]);

    const ooakCreateRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(ooakBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 2670,
      }),
    });
    expect(ooakCreateRes.status).toBe(200);
    const ooakCreated = (
      (await ooakCreateRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const ooakDb = requireDefined(
      await checkoutRepo.findOrderByNumber(ooakCreated.orderNumber),
      "ooak retry order",
    );
    const ooakPi = requireDefined(
      ooakDb.payments[0]?.providerReference,
      "ooak retry intent",
    );

    // First attempt declines
    await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: ooakPi,
      createdAt: new Date("2026-12-01T10:36:00.000Z"),
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
    });

    // Retry reuses the same order & PaymentIntent (own hold credited so not self-blocked)
    currentNow = new Date("2026-12-01T10:38:00.000Z");
    const ooakRetryRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(ooakBuyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 2670,
      }),
    });
    expect(ooakRetryRes.status).toBe(200);
    const ooakRetried = (
      (await ooakRetryRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(ooakRetried.orderNumber).toBe(ooakCreated.orderNumber);
    expect(ooakRetried.clientSecret).toBe(ooakCreated.clientSecret);

    // Second attempt succeeds
    const ooakSuccessHook = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: ooakPi,
      amountReceived: 267000,
      currency: "BDT",
    });
    expect(ooakSuccessHook.status).toBe(200);

    const ooakFinal = await checkoutRepo.findOrderByNumber(
      ooakCreated.orderNumber,
    );
    expect(ooakFinal?.orderStatus).toBe("CONFIRMED");
    expect(ooakFinal?.paymentStatus).toBe("PAID");
    expect(ooakFinal?.payments).toHaveLength(1);
    expect(ooakFinal?.payments[0]?.status).toBe("SUCCEEDED");
    expect(ooakFinal?.payments[0]?.failureCode).toBeNull();
    expect(ooakFinal?.payments[0]?.failureMessage).toBeNull();
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooakPiece.variantId },
        })
      ).stockQuantity,
    ).toBe(0);
    const remainingCart = await database.client.cartItem.findMany({
      where: { cart: { userId: ooakBuyer.user.id } },
    });
    expect(remainingCart).toHaveLength(0);
  });

  it("ignores delayed payment_intent.canceled for an older attempt after a fresh retry attempt exists", async () => {
    const buyer = await createTestUser();
    const piece = await createTestProduct({
      title: "Delayed Cancel Guard Bear",
      stockQuantity: 2,
    });
    await seedCartItems(buyer.user.id, [
      { productId: piece.id, variantId: piece.variantId, quantity: 1 },
    ]);

    const firstCreate = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(firstCreate.status).toBe(200);
    const created = (
      (await firstCreate.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbAfterFirst = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "first order",
    );
    const oldPi = requireDefined(
      dbAfterFirst.payments[0]?.providerReference,
      "old payment intent",
    );

    // Old PaymentIntent cancels at Stripe before its webhook arrives
    fakeGateway.setIntentState(oldPi, { status: "canceled" });

    // Customer retries with same fingerprint -> reusePendingOrder creates fresh attempt pi_2
    currentNow = new Date("2026-12-01T10:05:00.000Z");
    const retryCreate = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(retryCreate.status).toBe(200);
    const retried = (
      (await retryCreate.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(retried.orderNumber).toBe(created.orderNumber);
    expect(retried.clientSecret).not.toBe(created.clientSecret);

    const dbAfterRetry = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "retried order",
    );
    expect(dbAfterRetry.payments).toHaveLength(2);
    const freshPi = requireDefined(
      dbAfterRetry.payments.find((p) => p.providerReference !== oldPi)
        ?.providerReference,
      "fresh payment intent",
    );

    // Delayed payment_intent.canceled for oldPi arrives AFTER freshPi was created
    const delayedCancel = await postSignedWebhook({
      type: "payment_intent.canceled",
      providerReference: oldPi,
    });
    expect(delayedCancel.status).toBe(200);

    // Order must remain PENDING_PAYMENT, stock still held (1), freshPi still PENDING
    const dbAfterDelayedCancel = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "order after delayed cancel",
    );
    expect(dbAfterDelayedCancel.orderStatus).toBe("PENDING_PAYMENT");
    expect(dbAfterDelayedCancel.cancelReason).toBeNull();
    expect(
      dbAfterDelayedCancel.payments.find((p) => p.providerReference === oldPi)
        ?.status,
    ).toBe("CANCELLED");
    expect(
      dbAfterDelayedCancel.payments.find((p) => p.providerReference === freshPi)
        ?.status,
    ).toBe("PENDING");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: piece.variantId },
        })
      ).stockQuantity,
    ).toBe(1);

    // Customer completes payment on freshPi -> confirms cleanly
    const freshSuccess = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: freshPi,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(freshSuccess.status).toBe(200);
    const confirmed = await checkoutRepo.findOrderByNumber(created.orderNumber);
    expect(confirmed?.orderStatus).toBe("CONFIRMED");
    expect(confirmed?.paymentStatus).toBe("PAID");
    expect(confirmed?.transactionId).toBe(freshPi);
  });

  it("prevents concurrent first checkout from exposing a PaymentIntent for an already replaced order", async () => {
    const buyer = await createTestUser();
    const piece = await createTestProduct({
      title: "Concurrent First Checkout Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: piece.id, variantId: piece.variantId, quantity: 1 },
    ]);

    const tracked: { orderAId: string | null; firstIntentId: string | null } = {
      orderAId: null,
      firstIntentId: null,
    };
    let signalAPaused!: () => void;
    const aPausedPromise = new Promise<void>((resolve) => {
      signalAPaused = resolve;
    });
    let releaseA!: () => void;
    const aReleasePromise = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    fakeGateway.setCreateInterceptor(async (input, defaultCreate) => {
      if (tracked.orderAId === null) {
        tracked.orderAId = input.metadata.orderId;
        signalAPaused();
        await aReleasePromise;
        const createdIntent = await defaultCreate();
        tracked.firstIntentId = createdIntent.id;
        return createdIntent;
      }
      return defaultCreate();
    });

    try {
      // Request A commits Order A (0 Payment rows) and pauses at Stripe createPaymentIntent
      const requestAPromise = fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyer.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });

      await aPausedPromise;

      // Request B submits a different shipping address -> replaces Order A with Order B
      const requestBRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyer.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: {
            ...VALID_BD_ADDRESS,
            streetAddress: "House 99, Road 12, Banani",
          },
          expectedTotal: 1670,
        }),
      });
      expect(requestBRes.status).toBe(200);
      const orderB = (
        (await requestBRes.json()) as { data: CheckoutOrderCreateResponseDto }
      ).data;

      // Now release Request A's paused Stripe call
      releaseA();
      const requestARes = await requestAPromise;

      // Request A must NOT return 200 or expose clientSecret for replaced Order A
      expect(requestARes.status).toBe(409);
      const requestABody = (await requestARes.json()) as ErrorEnvelope & {
        data?: { clientSecret?: string };
      };
      expect(requestABody.error.code).toBe("CHECKOUT_CHANGED");
      expect(requestABody.data?.clientSecret).toBeUndefined();

      // Order A stays CANCELLED/REPLACED with no PENDING payment rows, and orphaned PI is canceled at Stripe
      const orderADb = requireDefined(
        tracked.orderAId
          ? await checkoutRepo.findOrderById(tracked.orderAId)
          : null,
        "replaced order A",
      );
      expect(orderADb.orderStatus).toBe("CANCELLED");
      expect(orderADb.cancelReason).toBe("REPLACED");
      expect(orderADb.payments.every((p) => p.status === "CANCELLED")).toBe(
        true,
      );
      const orphanedPiId = requireDefined(
        tracked.firstIntentId,
        "orphaned intent id",
      );
      expect(fakeGateway.getIntent(orphanedPiId)?.status).toBe("canceled");

      // Order B remains the sole active pending order with stock held once (3 -> 2)
      const orderBDb = requireDefined(
        await checkoutRepo.findOrderByNumber(orderB.orderNumber),
        "active order B",
      );
      expect(orderBDb.orderStatus).toBe("PENDING_PAYMENT");
      expect(
        (
          await database.client.productVariant.findUniqueOrThrow({
            where: { id: piece.variantId },
          })
        ).stockQuantity,
      ).toBe(2);
    } finally {
      fakeGateway.setCreateInterceptor(null);
    }
  });

  it("handles amount and currency mismatches in the expiry sweep without reporting CONFIRMED or looping forever", async () => {
    const buyerAmount = await createTestUser();
    const buyerCurrency = await createTestUser();
    const pieceAmount = await createTestProduct({
      title: "Sweep Amount Mismatch Bear",
      stockQuantity: 2,
    });
    const pieceCurrency = await createTestProduct({
      title: "Sweep Currency Mismatch Bear",
      stockQuantity: 2,
    });

    await seedCartItems(buyerAmount.user.id, [
      {
        productId: pieceAmount.id,
        variantId: pieceAmount.variantId,
        quantity: 1,
      },
    ]);
    await seedCartItems(buyerCurrency.user.id, [
      {
        productId: pieceCurrency.id,
        variantId: pieceCurrency.variantId,
        quantity: 1,
      },
    ]);

    const resAmount = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerAmount.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderAmount = (
      (await resAmount.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbAmount = requireDefined(
      await checkoutRepo.findOrderByNumber(orderAmount.orderNumber),
      "amount mismatch order",
    );
    const piAmount = requireDefined(
      dbAmount.payments[0]?.providerReference,
      "amount mismatch pi",
    );

    const resCurrency = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerCurrency.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderCurrency = (
      (await resCurrency.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbCurrency = requireDefined(
      await checkoutRepo.findOrderByNumber(orderCurrency.orderNumber),
      "currency mismatch order",
    );
    const piCurrency = requireDefined(
      dbCurrency.payments[0]?.providerReference,
      "currency mismatch pi",
    );

    // Stripe reports succeeded with wrong amount on order 1 and unsupported currency EUR on order 2
    fakeGateway.setIntentState(piAmount, {
      status: "succeeded",
      amountReceived: 500,
    });
    fakeGateway.setIntentState(piCurrency, {
      status: "succeeded",
      amountReceived: 167000,
      currency: "EUR",
    });

    // Advance past 30 minute hold and sweep
    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };
    currentNow = new Date("2026-12-01T10:35:00.000Z");
    const firstBatch = await expireStaleOrdersBatch(sweepDeps, 50);
    expect(firstBatch.confirmed).toBe(0);
    expect(firstBatch.mismatched).toBe(2);

    const afterAmount = requireDefined(
      await checkoutRepo.findOrderByNumber(orderAmount.orderNumber),
      "after amount mismatch sweep",
    );
    const afterCurrency = requireDefined(
      await checkoutRepo.findOrderByNumber(orderCurrency.orderNumber),
      "after currency mismatch sweep",
    );
    expect(afterAmount.orderStatus).toBe("CANCELLED");
    expect(afterAmount.cancelReason).toBe("PAYMENT_MISMATCH");
    expect(afterAmount.paymentStatus).toBe("FAILED");
    expect(afterAmount.payments[0]?.failureCode).toBe("PAYMENT_MISMATCH");

    expect(afterCurrency.orderStatus).toBe("CANCELLED");
    expect(afterCurrency.cancelReason).toBe("PAYMENT_MISMATCH");
    expect(afterCurrency.paymentStatus).toBe("FAILED");
    expect(afterCurrency.payments[0]?.failureCode).toBe("PAYMENT_MISMATCH");

    // Held stock is released for both
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceAmount.variantId },
        })
      ).stockQuantity,
    ).toBe(2);
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceCurrency.variantId },
        })
      ).stockQuantity,
    ).toBe(2);

    // Next sweep does NOT select or retry either mismatched order (no infinite loop)
    currentNow = new Date("2026-12-01T10:36:00.000Z");
    const remainingExpiredIds = await checkoutRepo.findExpiredPendingOrderIds(
      currentNow,
      100,
    );
    expect(remainingExpiredIds).not.toContain(dbAmount.id);
    expect(remainingExpiredIds).not.toContain(dbCurrency.id);

    const secondBatch = await expireStaleOrdersBatch(sweepDeps, 50);
    expect(secondBatch.mismatched).toBe(0);
    expect(secondBatch.confirmed).toBe(0);
  });

  it("tracks pending refunds until Stripe confirms completion or asynchronous failure, including status reconcile and idempotent retries (AC-14, AC-15)", async () => {
    const postSignedRefundWebhook = async (
      options: Parameters<
        FakeStripeGateway["buildSignedRefundWebhookPayload"]
      >[0],
    ): Promise<{ status: number; eventId: string }> => {
      const built = fakeGateway.buildSignedRefundWebhookPayload(options);
      createdWebhookEventIds.push(built.eventId);
      const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": built.signature,
        },
        body: built.payload,
      });
      return { status: res.status, eventId: built.eventId };
    };

    // --- Scenario A: pending refund -> duplicate PI webhook reuses refund -> refund.updated confirms REFUNDED -> stale pending does not downgrade ---
    const buyerPending = await createTestUser();
    const pieceA = await createTestProduct({
      title: "Async Refund Success Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerPending.user.id, [
      { productId: pieceA.id, variantId: pieceA.variantId, quantity: 1 },
    ]);

    const resA1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerPending.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderA1 = (
      (await resA1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderA1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1",
    );
    const piA1 = requireDefined(
      orderA1Db.payments[0]?.providerReference,
      "pi A1",
    );

    // Replace Order A1 so late success must refund
    const resA2 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerPending.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 22, Road 8, Gulshan",
        },
        expectedTotal: 1670,
      }),
    });
    expect(resA2.status).toBe(200);

    fakeGateway.setNextRefundOutcome({ status: "pending" });
    const lateSuccessA1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piA1,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(lateSuccessA1.status).toBe(200);

    // Must NOT be marked REFUNDED while Stripe refund is still pending
    const pendingDb = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "pending refund order",
    );
    expect(pendingDb.orderStatus).toBe("CANCELLED");
    expect(pendingDb.paymentStatus).toBe("UNPAID");
    expect(pendingDb.payments[0]?.status).toBe("SUCCEEDED");
    expect(pendingDb.payments[0]?.refundStatus).toBe("PENDING");
    const refundIdA1 = requireDefined(
      pendingDb.payments[0]?.refundId,
      "persisted refund id A1",
    );

    // Status read exposes refundStatus: "PENDING" and does not mark REFUNDED
    const statusPendingRes = await fetch(
      `${baseUrl}/api/checkout/orders/${orderA1.orderNumber}`,
      { headers: authHeaders(buyerPending.accessToken) },
    );
    expect(statusPendingRes.status).toBe(200);
    const statusPendingDto = (
      (await statusPendingRes.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(statusPendingDto.paymentStatus).toBe("UNPAID");
    expect(statusPendingDto.refundStatus).toBe("PENDING");

    // A duplicate payment_intent.succeeded with a new eventId checks existing refund without creating a second one
    const refundCountBeforeRetry = fakeGateway.getRefunds().length;
    const dupSuccessA1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piA1,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(dupSuccessA1.status).toBe(200);
    expect(fakeGateway.getRefunds().length).toBe(refundCountBeforeRetry);

    // Stripe confirms refund asynchronously via refund.updated -> now REFUNDED
    const refundSucceededHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: refundIdA1,
      providerReference: piA1,
      status: "succeeded",
    });
    expect(refundSucceededHook.status).toBe(200);

    const refundedDb = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "refunded order A1",
    );
    expect(refundedDb.paymentStatus).toBe("REFUNDED");
    expect(refundedDb.payments[0]?.refundStatus).toBe("SUCCEEDED");

    // Stale refund.updated(pending) must NOT downgrade SUCCEEDED/REFUNDED
    const stalePendingHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: refundIdA1,
      providerReference: piA1,
      status: "pending",
    });
    expect(stalePendingHook.status).toBe(200);
    const afterStalePending = await checkoutRepo.findOrderByNumber(
      orderA1.orderNumber,
    );
    expect(afterStalePending?.paymentStatus).toBe("REFUNDED");
    expect(afterStalePending?.payments[0]?.refundStatus).toBe("SUCCEEDED");

    // --- Scenario B: asynchronous refund failure leaves order UNPAID (and reverts REFUNDED if it fails later) ---
    const buyerFail = await createTestUser();
    const pieceB = await createTestProduct({
      title: "Async Refund Failure Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerFail.user.id, [
      { productId: pieceB.id, variantId: pieceB.variantId, quantity: 1 },
    ]);

    const resB1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerFail.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderB1 = (
      (await resB1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderB1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB1.orderNumber),
      "order B1",
    );
    const piB1 = requireDefined(
      orderB1Db.payments[0]?.providerReference,
      "pi B1",
    );

    await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerFail.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 33, Road 9, Uttara",
        },
        expectedTotal: 1670,
      }),
    });

    fakeGateway.setNextRefundOutcome({ status: "pending" });
    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piB1,
      amountReceived: 167000,
      currency: "BDT",
    });
    const b1Pending = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB1.orderNumber),
      "order B1 pending refund",
    );
    const refundIdB1 = requireDefined(
      b1Pending.payments[0]?.refundId,
      "refund id B1",
    );

    // Async refund.failed arrives -> refundStatus = FAILED, failure reason saved, Order stays UNPAID
    const refundFailedHook = await postSignedRefundWebhook({
      type: "refund.failed",
      refundId: refundIdB1,
      providerReference: piB1,
      status: "failed",
      failureReason: "expired_or_canceled_card",
    });
    expect(refundFailedHook.status).toBe(200);

    const b1Failed = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB1.orderNumber),
      "order B1 failed refund",
    );
    expect(b1Failed.orderStatus).toBe("CANCELLED");
    expect(b1Failed.paymentStatus).toBe("UNPAID");
    expect(b1Failed.payments[0]?.refundStatus).toBe("FAILED");
    expect(b1Failed.payments[0]?.refundFailureReason).toBe(
      "expired_or_canceled_card",
    );

    // Also verify an asynchronous refund.failed on an already-REFUNDED order (Scenario A) reverts paymentStatus from REFUNDED to UNPAID
    const lateFailureOnA1 = await postSignedRefundWebhook({
      type: "refund.failed",
      refundId: refundIdA1,
      providerReference: piA1,
      status: "failed",
      failureReason: "lost_or_stolen_card",
    });
    expect(lateFailureOnA1.status).toBe(200);
    const a1Reverted = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 reverted after async failure",
    );
    expect(a1Reverted.paymentStatus).toBe("UNPAID");
    expect(a1Reverted.payments[0]?.refundStatus).toBe("FAILED");
    expect(a1Reverted.payments[0]?.refundFailureReason).toBe(
      "lost_or_stolen_card",
    );

    // --- Scenario C: Status read reconciles pending refund directly via retrieveRefund ---
    const buyerRec = await createTestUser();
    const pieceC = await createTestProduct({
      title: "Status Reconcile Refund Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerRec.user.id, [
      { productId: pieceC.id, variantId: pieceC.variantId, quantity: 1 },
    ]);

    const resC1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerRec.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    const orderC1 = (
      (await resC1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderC1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderC1.orderNumber),
      "order C1",
    );
    const piC1 = requireDefined(
      orderC1Db.payments[0]?.providerReference,
      "pi C1",
    );

    await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerRec.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 44, Road 10, Mirpur",
        },
        expectedTotal: 1670,
      }),
    });

    fakeGateway.setNextRefundOutcome({ status: "pending" });
    await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piC1,
      amountReceived: 167000,
      currency: "BDT",
    });
    const c1Pending = requireDefined(
      await checkoutRepo.findOrderByNumber(orderC1.orderNumber),
      "order C1 pending refund",
    );
    const refundIdC1 = requireDefined(
      c1Pending.payments[0]?.refundId,
      "refund id C1",
    );

    // Refund completes at Stripe without webhook delivery; status read reconciles it
    fakeGateway.setRefundState(refundIdC1, { status: "succeeded" });
    const statusC1Res = await fetch(
      `${baseUrl}/api/checkout/orders/${orderC1.orderNumber}`,
      { headers: authHeaders(buyerRec.accessToken) },
    );
    expect(statusC1Res.status).toBe(200);
    const statusC1Dto = (
      (await statusC1Res.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(statusC1Dto.paymentStatus).toBe("REFUNDED");
    expect(statusC1Dto.refundStatus).toBe("SUCCEEDED");
  });

  it("protects a renewed hold before cancel, reconciles a hold canceled in flight, and revalidates reuse before returning a client secret (AC-10, AC-13)", async () => {
    // --- Scenario A: order is renewed while expireSingleOrder is retrieving the PaymentIntent ---
    const buyerA = await createTestUser();
    const pieceA = await createTestProduct({
      title: "Renewed During Retrieve Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerA.user.id, [
      { productId: pieceA.id, variantId: pieceA.variantId, quantity: 1 },
    ]);

    const resA = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resA.status).toBe(200);
    const createdA = (
      (await resA.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderADb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdA.orderNumber),
      "order A",
    );
    const paymentA = requireDefined(orderADb.payments[0], "payment A");

    const sweepNow = new Date("2026-12-07T10:30:01.000Z");
    await database.client.order.update({
      where: { id: orderADb.id },
      data: { expiresAt: new Date("2026-12-07T10:30:00.000Z") },
    });

    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => sweepNow },
      logger: silentLogger,
    };

    fakeGateway.setRetrieveInterceptor(async (ref, defaultRetrieve) => {
      const snapshot = await defaultRetrieve();
      if (ref === paymentA.providerReference) {
        const renewed = await checkoutRepo.markOrderAndPaymentReused({
          orderId: orderADb.id,
          paymentId: paymentA.id,
          expiresAt: new Date(sweepNow.getTime() + 30 * 60_000),
          notes: "Renewed before sweep cancel",
          now: sweepNow,
          staleFailureFingerprint: null,
        });
        expect(renewed.outcome).toBe("REUSED");
      }
      return snapshot;
    });

    try {
      const outcomeA = await expireSingleOrder(sweepDeps, orderADb.id);
      expect(outcomeA).toBe("SKIPPED");
    } finally {
      fakeGateway.setRetrieveInterceptor(null);
    }

    const afterA = requireDefined(
      await checkoutRepo.findOrderById(orderADb.id),
      "order A after sweep",
    );
    expect(afterA.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterA.cancelReason).toBeNull();
    expect(afterA.expiresAt?.getTime()).toBeGreaterThan(sweepNow.getTime());
    expect(fakeGateway.getIntent(paymentA.providerReference)?.status).toBe(
      "requires_payment_method",
    );
    const stockA = await database.client.productVariant.findUnique({
      where: { id: pieceA.variantId },
      select: { stockQuantity: true },
    });
    expect(stockA?.stockQuantity).toBe(0);

    // Renewed order can still be confirmed via its PaymentIntent
    const successA = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: paymentA.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(successA.status).toBe(200);
    const confirmedA = await checkoutRepo.findOrderById(orderADb.id);
    expect(confirmedA?.orderStatus).toBe("CONFIRMED");
    expect(confirmedA?.paymentStatus).toBe("PAID");

    // --- Scenario B: order is renewed while expireSingleOrder is inside cancelPaymentIntent ---
    const buyerB = await createTestUser();
    const pieceB = await createTestProduct({
      title: "Renewed During Cancel Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerB.user.id, [
      { productId: pieceB.id, variantId: pieceB.variantId, quantity: 1 },
    ]);

    const resB = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resB.status).toBe(200);
    const createdB = (
      (await resB.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderBDb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdB.orderNumber),
      "order B",
    );
    const paymentB = requireDefined(orderBDb.payments[0], "payment B");

    await database.client.order.update({
      where: { id: orderBDb.id },
      data: { expiresAt: new Date("2026-12-07T10:30:00.000Z") },
    });

    fakeGateway.setCancelInterceptor(async (ref, defaultCancel) => {
      if (ref === paymentB.providerReference) {
        const renewed = await checkoutRepo.markOrderAndPaymentReused({
          orderId: orderBDb.id,
          paymentId: paymentB.id,
          expiresAt: new Date(sweepNow.getTime() + 30 * 60_000),
          notes: "Renewed during Stripe cancel",
          now: sweepNow,
          staleFailureFingerprint: null,
        });
        expect(renewed.outcome).toBe("REUSED");
      }
      return defaultCancel();
    });

    try {
      const outcomeB = await expireSingleOrder(sweepDeps, orderBDb.id);
      expect(outcomeB).toBe("CANCELLED");
    } finally {
      fakeGateway.setCancelInterceptor(null);
    }

    expect(fakeGateway.getIntent(paymentB.providerReference)?.status).toBe(
      "canceled",
    );
    const afterB = requireDefined(
      await checkoutRepo.findOrderById(orderBDb.id),
      "order B after sweep",
    );
    expect(afterB.orderStatus).toBe("CANCELLED");
    expect(afterB.cancelReason).toBe("PAYMENT_FAILED");
    expect(afterB.payments[0]?.status).toBe("CANCELLED");
    const stockB = await database.client.productVariant.findUnique({
      where: { id: pieceB.variantId },
      select: { stockQuantity: true },
    });
    expect(stockB?.stockQuantity).toBe(1);

    // Buyer B can immediately retry and complete payment with a live PaymentIntent
    const retryBRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(retryBRes.status).toBe(200);
    const retryB = (
      (await retryBRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(retryB.orderNumber).not.toBe(createdB.orderNumber);
    const retryBDb = requireDefined(
      await checkoutRepo.findOrderByNumber(retryB.orderNumber),
      "retried order B",
    );
    const retryBPi = requireDefined(
      retryBDb.payments[0]?.providerReference,
      "retried payment B",
    );
    expect(fakeGateway.getIntent(retryBPi)?.status).toBe(
      "requires_payment_method",
    );
    const successB = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: retryBPi,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(successB.status).toBe(200);
    const confirmedB = await checkoutRepo.findOrderById(retryBDb.id);
    expect(confirmedB?.orderStatus).toBe("CONFIRMED");
    expect(confirmedB?.paymentStatus).toBe("PAID");

    // --- Scenario C: PaymentIntent cancels at Stripe between reuse's initial retrieve and post-renewal check ---
    const buyerC = await createTestUser();
    const pieceC = await createTestProduct({
      title: "Canceled During Reuse Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerC.user.id, [
      { productId: pieceC.id, variantId: pieceC.variantId, quantity: 1 },
    ]);

    const resC = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerC.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resC.status).toBe(200);
    const createdC = (
      (await resC.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderCDb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdC.orderNumber),
      "order C",
    );
    const paymentC = requireDefined(orderCDb.payments[0], "payment C");

    let scenarioCRetrieves = 0;
    fakeGateway.setRetrieveInterceptor(async (ref, defaultRetrieve) => {
      const snapshot = await defaultRetrieve();
      if (ref === paymentC.providerReference) {
        scenarioCRetrieves += 1;
        if (scenarioCRetrieves === 1) {
          // Simulate an in-flight expiry sweep cancelling the PI at Stripe
          // right after reuse's initial retrieve saw requires_payment_method.
          fakeGateway.setIntentState(paymentC.providerReference, {
            status: "canceled",
          });
        }
      }
      return snapshot;
    });

    let retryCRes: Response;
    try {
      retryCRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyerC.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });
    } finally {
      fakeGateway.setRetrieveInterceptor(null);
    }

    expect(retryCRes.status).toBe(200);
    const retryC = (
      (await retryCRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    expect(retryC.orderNumber).toBe(createdC.orderNumber);
    expect(retryC.clientSecret).not.toBe(createdC.clientSecret);

    const afterC = requireDefined(
      await checkoutRepo.findOrderById(orderCDb.id),
      "order C after reuse revalidation",
    );
    const oldAttemptC = afterC.payments.find(
      (p) => p.providerReference === paymentC.providerReference,
    );
    const freshAttemptC = afterC.payments.find(
      (p) => p.providerReference !== paymentC.providerReference,
    );
    expect(oldAttemptC?.status).toBe("CANCELLED");
    expect(freshAttemptC?.status).toBe("PENDING");
    const freshPiC = requireDefined(
      freshAttemptC?.providerReference,
      "fresh payment C",
    );
    expect(fakeGateway.getIntent(freshPiC)?.status).toBe(
      "requires_payment_method",
    );

    const successC = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: freshPiC,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(successC.status).toBe(200);
    const confirmedC = await checkoutRepo.findOrderById(orderCDb.id);
    expect(confirmedC?.orderStatus).toBe("CONFIRMED");
    expect(confirmedC?.paymentStatus).toBe("PAID");

    // --- Scenario D: a newer active attempt is attached while expireSingleOrder cancels the older PaymentIntent ---
    const buyerD = await createTestUser();
    const pieceD = await createTestProduct({
      title: "Superseded During Cancel Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerD.user.id, [
      { productId: pieceD.id, variantId: pieceD.variantId, quantity: 1 },
    ]);

    const resD = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerD.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resD.status).toBe(200);
    const createdD = (
      (await resD.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderDDb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdD.orderNumber),
      "order D",
    );
    const paymentD1 = requireDefined(orderDDb.payments[0], "payment D1");

    await database.client.order.update({
      where: { id: orderDDb.id },
      data: { expiresAt: new Date("2026-12-07T10:30:00.000Z") },
    });

    let freshPiD2 = "";
    fakeGateway.setCancelInterceptor(async (ref, defaultCancel) => {
      const canceledSnapshot = await defaultCancel();
      if (ref === paymentD1.providerReference) {
        const retryDRes = await fetch(`${baseUrl}/api/checkout/orders`, {
          method: "POST",
          headers: authHeaders(buyerD.accessToken),
          body: JSON.stringify({
            currency: "BDT",
            shippingAddress: VALID_BD_ADDRESS,
            expectedTotal: 1670,
          }),
        });
        expect(retryDRes.status).toBe(200);
        const reloadedD = requireDefined(
          await checkoutRepo.findOrderById(orderDDb.id),
          "order D after concurrent fresh attempt",
        );
        freshPiD2 = requireDefined(
          reloadedD.payments.find(
            (p) => p.providerReference !== paymentD1.providerReference,
          )?.providerReference,
          "fresh payment D2",
        );
      }
      return canceledSnapshot;
    });

    try {
      const outcomeD = await expireSingleOrder(sweepDeps, orderDDb.id);
      expect(outcomeD).toBe("SKIPPED");
    } finally {
      fakeGateway.setCancelInterceptor(null);
    }

    const afterD = requireDefined(
      await checkoutRepo.findOrderById(orderDDb.id),
      "order D after sweep",
    );
    expect(afterD.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterD.cancelReason).toBeNull();
    expect(
      afterD.payments.find(
        (p) => p.providerReference === paymentD1.providerReference,
      )?.status,
    ).toBe("CANCELLED");
    expect(
      afterD.payments.find((p) => p.providerReference === freshPiD2)?.status,
    ).toBe("PENDING");
    const stockD = await database.client.productVariant.findUnique({
      where: { id: pieceD.variantId },
      select: { stockQuantity: true },
    });
    expect(stockD?.stockQuantity).toBe(0);

    const successD = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: freshPiD2,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(successD.status).toBe(200);
    const confirmedD = await checkoutRepo.findOrderById(orderDDb.id);
    expect(confirmedD?.orderStatus).toBe("CONFIRMED");
    expect(confirmedD?.paymentStatus).toBe("PAID");
  });

  it("records a fresh same second decline after a millisecond retry while still ignoring older declines (AC-11, AC-12)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Same Second Decline Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderDb = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "same-second decline order",
    );
    const payment = requireDefined(orderDb.payments[0], "payment row");

    // Simulate a retry timestamp containing milliseconds within 12:00:00
    const retryAt = new Date("2026-12-07T12:00:00.750Z");
    const reused = await checkoutRepo.markOrderAndPaymentReused({
      orderId: orderDb.id,
      paymentId: payment.id,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      notes: null,
      now: retryAt,
      staleFailureFingerprint: null,
    });
    expect(reused.outcome).toBe("REUSED");

    // Fresh decline in the SAME second (Stripe encodes event.created as whole second 12:00:00.000Z)
    const sameSecondFail = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T12:00:00.900Z"),
      failureCode: "insufficient_funds",
      failureMessage: "Your card has insufficient funds.",
    });
    expect(sameSecondFail.status).toBe(200);

    const afterSameSecond = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after same-second decline",
    );
    expect(afterSameSecond.payments[0]?.status).toBe("FAILED");
    expect(afterSameSecond.payments[0]?.failureCode).toBe("insufficient_funds");
    expect(afterSameSecond.payments[0]?.failureMessage).toBe(
      "Your card has insufficient funds.",
    );

    // Retry again at 12:00:05.750Z, then deliver an OLDER decline from 11:59:00.000Z (past the drift tolerance) -> must be ignored
    const secondRetryAt = new Date("2026-12-07T12:00:05.750Z");
    const reusedAgain = await checkoutRepo.markOrderAndPaymentReused({
      orderId: orderDb.id,
      paymentId: payment.id,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      notes: null,
      now: secondRetryAt,
      staleFailureFingerprint: null,
    });
    expect(reusedAgain.outcome).toBe("REUSED");

    const staleFail = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T11:59:00.000Z"),
      failureCode: "expired_card",
      failureMessage: "Stale decline from earlier second.",
    });
    expect(staleFail.status).toBe(200);

    const afterStale = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after stale decline",
    );
    expect(afterStale.payments[0]?.status).toBe("PENDING");
    expect(afterStale.payments[0]?.failureCode).toBeNull();
  });

  it("ignores a same-second stale-fingerprint decline after retry yet still records a fresh charge decline (AC-11, AC-12)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Same Second Stale Fingerprint Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderDb = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "stale fingerprint order",
    );
    const payment = requireDefined(orderDb.payments[0], "payment row");

    const retryAt = new Date("2026-12-07T12:00:00.750Z");
    const reused = await checkoutRepo.markOrderAndPaymentReused({
      orderId: orderDb.id,
      paymentId: payment.id,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      notes: null,
      now: retryAt,
      staleFailureFingerprint: "charge:ch_old",
    });
    expect(reused.outcome).toBe("REUSED");

    const staleFail = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T12:00:00.000Z"),
      failureCode: "insufficient_funds",
      failureMessage: "Stale decline from the previous attempt.",
      failureChargeId: "ch_old",
    });
    expect(staleFail.status).toBe(200);

    const afterStale = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after stale fingerprint decline",
    );
    expect(afterStale.payments[0]?.status).toBe("PENDING");
    expect(afterStale.payments[0]?.failureCode).toBeNull();
    expect(afterStale.payments[0]?.failureMessage).toBeNull();

    const freshFail = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T12:00:00.000Z"),
      failureCode: "card_declined",
      failureMessage: "Fresh decline from the retry.",
      failureChargeId: "ch_new",
    });
    expect(freshFail.status).toBe(200);

    const afterFresh = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after fresh decline",
    );
    expect(afterFresh.payments[0]?.status).toBe("FAILED");
    expect(afterFresh.payments[0]?.failureCode).toBe("card_declined");
    expect(afterFresh.payments[0]?.failureMessage).toBe(
      "Fresh decline from the retry.",
    );
    expect(afterFresh.payments[0]?.failureFingerprint).toBe("charge:ch_new");
  });

  it("records a fresh decline within server clock drift of a retry stamp and ignores one past the tolerance (AC-11, AC-12)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Clock Drift Decline Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderDb = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "clock drift order",
    );
    const payment = requireDefined(orderDb.payments[0], "payment row");

    // Server clock runs 30 seconds ahead of Stripe: the retry stamp is 12:05:00
    // and a genuine fresh decline carries Stripe's 12:04:30 event time.
    const reused = await checkoutRepo.markOrderAndPaymentReused({
      orderId: orderDb.id,
      paymentId: payment.id,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      notes: null,
      now: new Date("2026-12-07T12:05:00.000Z"),
      staleFailureFingerprint: null,
    });
    expect(reused.outcome).toBe("REUSED");

    const withinDrift = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T12:04:30.000Z"),
      failureCode: "card_declined",
      failureMessage: "Your card was declined.",
    });
    expect(withinDrift.status).toBe(200);

    const afterDrift = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after within drift decline",
    );
    expect(afterDrift.payments[0]?.status).toBe("FAILED");
    expect(afterDrift.payments[0]?.failureCode).toBe("card_declined");
    expect(afterDrift.payments[0]?.lastStripeEventCreatedAt).toEqual(
      new Date("2026-12-07T12:04:30.000Z"),
    );

    // Retry at 12:10:00, then deliver a decline from 12:08:30 (90 seconds before
    // the stamp, past the one minute tolerance) -> must stay ignored.
    const reusedAgain = await checkoutRepo.markOrderAndPaymentReused({
      orderId: orderDb.id,
      paymentId: payment.id,
      expiresAt: new Date(Date.now() + 30 * 60_000),
      notes: null,
      now: new Date("2026-12-07T12:10:00.000Z"),
      staleFailureFingerprint: null,
    });
    expect(reusedAgain.outcome).toBe("REUSED");

    const pastTolerance = await postSignedWebhook({
      type: "payment_intent.payment_failed",
      providerReference: payment.providerReference,
      createdAt: new Date("2026-12-07T12:08:30.000Z"),
      failureCode: "expired_card",
      failureMessage: "Stale decline beyond the drift tolerance.",
    });
    expect(pastTolerance.status).toBe(200);

    const afterPastTolerance = requireDefined(
      await checkoutRepo.findOrderById(orderDb.id),
      "order after past tolerance decline",
    );
    expect(afterPastTolerance.payments[0]?.status).toBe("PENDING");
    expect(afterPastTolerance.payments[0]?.failureCode).toBeNull();
    expect(afterPastTolerance.payments[0]?.failureMessage).toBeNull();
  });

  it("falls back past null addresses and malformed newest shippingAddress snapshots within the bounded window to the latest valid prefill (AC-4)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Prefill Fallback Bear",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const baseTime = new Date("2026-11-01T10:00:00.000Z").getTime();

    // Oldest order (#0): valid Canadian shipping address
    await database.client.order.create({
      data: {
        orderNumber: `CP-261101-${String(Math.floor(Math.random() * 900000) + 100000)}`,
        userId: buyer.user.id,
        currency: "USD",
        subtotalAmount: 22,
        shippingAmount: 20,
        discountAmount: 0,
        totalAmount: 42,
        orderStatus: "CONFIRMED",
        paymentStatus: "PAID",
        paymentGateway: "STRIPE",
        shippingAddress: {
          ...VALID_CA_ADDRESS,
          streetAddress: "77 Valid Older Prefill Ave",
          countryName: "Canada",
        },
        billingAddress: {
          ...VALID_CA_ADDRESS,
          streetAddress: "77 Valid Older Prefill Ave",
          countryName: "Canada",
        },
        createdAt: new Date(baseTime),
      },
    });

    // 15 malformed non-null orders (within the 20-order window) + 22 null-address orders (filtered out in SQL)
    for (let i = 1; i <= 15; i += 1) {
      await database.client.order.create({
        data: {
          orderNumber: `CP-2611${String((i % 28) + 1).padStart(2, "0")}-${String(Math.floor(Math.random() * 900000) + 100000)}`,
          userId: buyer.user.id,
          currency: "BDT",
          subtotalAmount: 1500,
          shippingAmount: 170,
          discountAmount: 0,
          totalAmount: 1670,
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          paymentGateway: "STRIPE",
          cancelReason: "EXPIRED",
          shippingAddress: { brokenLegacyField: i, fullName: "Incomplete" },
          billingAddress: { brokenLegacyField: i },
          createdAt: new Date(baseTime + i * 60_000),
        },
      });
    }
    for (let i = 16; i <= 37; i += 1) {
      await database.client.order.create({
        data: {
          orderNumber: `CP-2611${String((i % 28) + 1).padStart(2, "0")}-${String(Math.floor(Math.random() * 900000) + 100000)}`,
          userId: buyer.user.id,
          currency: "BDT",
          subtotalAmount: 1500,
          shippingAmount: 170,
          discountAmount: 0,
          totalAmount: 1670,
          orderStatus: "CONFIRMED",
          paymentStatus: "PAID",
          paymentGateway: "STRIPE",
          digitalOnly: true,
          createdAt: new Date(baseTime + i * 60_000),
        },
      });
    }

    const findManySpy = vi.spyOn(database.client.order, "findMany");
    try {
      const res = await fetch(`${baseUrl}/api/checkout`, {
        headers: authHeaders(buyer.accessToken),
      });
      expect(res.status).toBe(200);
      const payload = ((await res.json()) as { data: CheckoutPayloadDto }).data;

      expect(findManySpy).toHaveBeenCalledTimes(1);
      expect(payload.context.prefillAddress.streetAddress).toBe(
        "77 Valid Older Prefill Ave",
      );
      expect(payload.context.prefillAddress.countryCode).toBe("CA");
      expect(payload.quote.countryCode).toBe("CA");
    } finally {
      findManySpy.mockRestore();
    }
  });

  it("does not overwrite a newer concurrent cart quantity when a stale checkout quote attempts silent lowering", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Concurrent Cart Lowering Shawl",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 5 },
    ]);

    const cartRepo = new PrismaCartRepository(database.client);
    const concurrentEditTime = new Date(currentNow.getTime() + 1_000);

    // Case 1: Concurrent tab edit (`quantity: 5 -> 1`, bumping carts.updated_at)
    // commits between `loadReadContext` (saw 5 against stock 3) and `lowerCartItemQuantitiesSilently`.
    let concurrentEditRan = false;
    const racingRepo = Object.create(checkoutRepo) as PrismaCheckoutRepository;
    racingRepo.loadReadContext = async (userId: string, now: Date) => {
      const snapshot = await checkoutRepo.loadReadContext(userId, now);
      if (!concurrentEditRan) {
        concurrentEditRan = true;
        await cartRepo.withLockedCart(
          userId,
          concurrentEditTime,
          async (tx) => {
            await tx.updateItemQuantity({
              variantId: prod.variantId,
              quantity: 1,
              now: concurrentEditTime,
            });
          },
        );
      }
      return snapshot;
    };

    const payload = await getCheckout(
      {
        checkout: racingRepo,
        gateway: fakeGateway,
        imageUrls: identityImageUrls,
        clock: { now: () => currentNow },
        logger: silentLogger,
      },
      buyer.user.id,
      {},
    );

    expect(concurrentEditRan).toBe(true);
    expect(payload.quote.lines[0]?.quantity).toBe(3);

    const persistedItem = await database.client.cartItem.findFirst({
      where: {
        cart: { userId: buyer.user.id },
        variantId: prod.variantId,
      },
    });
    expect(persistedItem?.quantity).toBe(1);

    // Case 2: Same-millisecond edit (`5 -> 2`, same carts.updated_at) is also preserved
    // by the conditional `quantity = previousQuantity` SQL guard.
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 5 },
    ]);
    const cartRow = requireDefined(
      await database.client.cart.findUnique({
        where: { userId: buyer.user.id },
      }),
      "buyer cart",
    );
    await database.client.cartItem.updateMany({
      where: { cartId: cartRow.id, variantId: prod.variantId },
      data: { quantity: 2 },
    });
    await checkoutRepo.lowerCartItemQuantitiesSilently(
      cartRow.id,
      cartRow.updatedAt,
      [{ variantId: prod.variantId, previousQuantity: 5, quantity: 3 }],
    );
    const afterSameMsEdit = await database.client.cartItem.findFirst({
      where: { cartId: cartRow.id, variantId: prod.variantId },
    });
    expect(afterSameMsEdit?.quantity).toBe(2);

    // Case 3: Non-racing lowering (`5 -> 3`) still persists without bumping carts.updated_at.
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 5 },
    ]);
    const cartBeforePassiveLower = requireDefined(
      await database.client.cart.findUnique({
        where: { userId: buyer.user.id },
      }),
      "cart before passive lower",
    );
    await checkoutRepo.lowerCartItemQuantitiesSilently(
      cartBeforePassiveLower.id,
      cartBeforePassiveLower.updatedAt,
      [{ variantId: prod.variantId, previousQuantity: 5, quantity: 3 }],
    );
    const afterPassiveLower = requireDefined(
      await database.client.cart.findUnique({
        where: { userId: buyer.user.id },
        include: { items: true },
      }),
      "cart after passive lower",
    );
    expect(afterPassiveLower.items[0]?.quantity).toBe(3);
    expect(afterPassiveLower.updatedAt.getTime()).toBe(
      cartBeforePassiveLower.updatedAt.getTime(),
    );
  });

  it("bounds prefill order history lookup to a single query when many historical orders lack a valid address (AC-4)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Bounded Prefill Scarf",
      stockQuantity: 3,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const baseTime = new Date("2026-10-01T10:00:00.000Z").getTime();
    for (let i = 1; i <= 25; i += 1) {
      await database.client.order.create({
        data: {
          orderNumber: `CP-2610${String((i % 28) + 1).padStart(2, "0")}-${String(Math.floor(Math.random() * 900000) + 100000)}`,
          userId: buyer.user.id,
          currency: "BDT",
          subtotalAmount: 1500,
          shippingAmount: 170,
          discountAmount: 0,
          totalAmount: 1670,
          orderStatus: "CANCELLED",
          paymentStatus: "UNPAID",
          paymentGateway: "STRIPE",
          cancelReason: "EXPIRED",
          shippingAddress: { legacyBrokenOrder: i },
          billingAddress: { legacyBrokenOrder: i },
          createdAt: new Date(baseTime + i * 60_000),
        },
      });
    }

    const findManySpy = vi.spyOn(database.client.order, "findMany");
    try {
      const res = await fetch(`${baseUrl}/api/checkout`, {
        headers: authHeaders(buyer.accessToken),
      });
      expect(res.status).toBe(200);
      const payload = ((await res.json()) as { data: CheckoutPayloadDto }).data;

      // Single bounded query — never paginates unboundedly through all historical orders
      expect(findManySpy).toHaveBeenCalledTimes(1);
      expect(payload.context.prefillAddress).toEqual({
        fullName: buyer.user.name,
        phone: "+8801711111111",
      });
      expect(payload.quote.countryCode).toBe("BD");
    } finally {
      findManySpy.mockRestore();
    }
  });

  it("reuses a concurrently attached fresh attempt instead of creating a second live PaymentIntent during canceled-intent retries (AC-10)", async () => {
    const buyer = await createTestUser();
    const prod = await createTestProduct({
      title: "Canceled Intent Race Blanket",
      stockQuantity: 2,
    });
    await seedCartItems(buyer.user.id, [
      { productId: prod.id, variantId: prod.variantId, quantity: 1 },
    ]);

    const initialRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(initialRes.status).toBe(200);
    const initialOrder = (
      (await initialRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const initialDb = requireDefined(
      await checkoutRepo.findOrderByNumber(initialOrder.orderNumber),
      "initial canceled race order",
    );
    const canceledPi = requireDefined(
      initialDb.payments[0]?.providerReference,
      "initial payment intent",
    );
    fakeGateway.setIntentState(canceledPi, { status: "canceled" });

    // Interleaving: Request B retrieves canceled attempt 1, then pauses while Request A
    // completes its own retry and attaches fresh attempt 2 before Request B reloads the order.
    let releaseRequestB!: () => void;
    const requestBReadyToResume = new Promise<void>((resolve) => {
      releaseRequestB = resolve;
    });
    let markRequestBEnteredRetrieve!: () => void;
    const requestBEnteredRetrieve = new Promise<void>((resolve) => {
      markRequestBEnteredRetrieve = resolve;
    });

    let retrieveCalls = 0;
    fakeGateway.setRetrieveInterceptor(async (ref, defaultRetrieve) => {
      const snapshot = await defaultRetrieve();
      if (ref === canceledPi) {
        retrieveCalls += 1;
        if (retrieveCalls === 1) {
          markRequestBEnteredRetrieve();
          await requestBReadyToResume;
        }
      }
      return snapshot;
    });

    const requestBPromise = fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });

    await requestBEnteredRetrieve;

    const requestARes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(requestARes.status).toBe(200);
    const requestAData = (
      (await requestARes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    // Request A has inserted attempt 2; now let Request B proceed
    releaseRequestB();
    const requestBRes = await requestBPromise;
    fakeGateway.setRetrieveInterceptor(null);

    expect(requestBRes.status).toBe(200);
    const requestBData = (
      (await requestBRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    expect(requestBData.orderNumber).toBe(initialOrder.orderNumber);
    expect(requestBData.clientSecret).toBe(requestAData.clientSecret);
    expect(requestAData.clientSecret).not.toBe(initialOrder.clientSecret);

    const updatedDb = requireDefined(
      await checkoutRepo.findOrderByNumber(initialOrder.orderNumber),
      "order after concurrent canceled-intent retries",
    );
    expect(updatedDb.payments).toHaveLength(2);
    const canceledAttempt = requireDefined(
      updatedDb.payments.find((p) => p.providerReference === canceledPi),
      "canceled attempt 1 row",
    );
    const activeAttempt = requireDefined(
      updatedDb.payments.find((p) => p.providerReference !== canceledPi),
      "fresh attempt 2 row",
    );
    expect(canceledAttempt.status).toBe("CANCELLED");
    expect(activeAttempt.status).toBe("PENDING");

    const orderCreateKeys = fakeGateway
      .getCreateHistory()
      .filter((entry) => entry.metadata.orderId === initialDb.id)
      .map((entry) => entry.idempotencyKey);
    expect(orderCreateKeys).toEqual([
      `order:${initialDb.id}:pi:1`,
      `order:${initialDb.id}:pi:2`,
    ]);

    // Defense in depth: repository refuses to record a second distinct active attempt
    const activePi = activeAttempt.providerReference;
    const conflictingRecord =
      await checkoutRepo.recordPaymentAttemptIfOrderPending({
        orderId: initialDb.id,
        providerReference: `pi_fake_conflicting_${randomUUID().slice(0, 8)}`,
        amount: initialDb.totalAmount,
        currency: "BDT",
        now: currentNow,
      });
    expect(conflictingRecord.outcome).toBe("ACTIVE_ATTEMPT_EXISTS");
    if (conflictingRecord.outcome === "ACTIVE_ATTEMPT_EXISTS") {
      expect(conflictingRecord.activeProviderReference).toBe(activePi);
      expect(conflictingRecord.payment.status).toBe("CANCELLED");
    }
  });

  it("does not return a cancelled payment attempt conflict as RECORDED", async () => {
    const buyer = await createTestUser();
    const piece = await createTestProduct({
      title: "Cancelled Attempt Conflict Piece",
      stockQuantity: 1,
    });
    await seedCartItems(buyer.user.id, [
      { productId: piece.id, variantId: piece.variantId, quantity: 1 },
    ]);
    const createRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (
      (await createRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const dbOrder = requireDefined(
      await checkoutRepo.findOrderByNumber(created.orderNumber),
      "cancelled attempt conflict order",
    );
    const payment = requireDefined(
      dbOrder.payments[0],
      "cancelled attempt conflict payment",
    );
    await checkoutRepo.markPaymentCancelled(payment.id);

    const result = await checkoutRepo.recordPaymentAttemptIfOrderPending({
      orderId: dbOrder.id,
      providerReference: payment.providerReference,
      amount: dbOrder.totalAmount,
      currency: "BDT",
      now: currentNow,
    });

    expect(result.outcome).toBe("PAYMENT_CANCELLED");
    expect(result.payment.status).toBe("CANCELLED");
    expect(result.payment.id).toBe(payment.id);
  });

  it("does not cancel a concurrently recovered pending order when the original initial create fails (AC-10)", async () => {
    const buyer = await createTestUser();
    const ooak = await createTestProduct({
      title: "Initial Create Recovery Piece",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyer.user.id, [
      { productId: ooak.id, variantId: ooak.variantId, quantity: 1 },
    ]);

    let requestBRes: Response | null = null;
    fakeGateway.setCreateInterceptor(async (_input, _defaultCreate) => {
      // Request A has committed the PENDING_PAYMENT order (0 payments, stock = 0).
      // Clear interceptor so Request B recovers the order and attaches attempt 1 before Request A throws.
      fakeGateway.setCreateInterceptor(null);
      requestBRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyer.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });
      throw new PaymentProviderError("Simulated delayed create failure");
    });

    const requestARes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyer.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });

    expect(requestARes.status).toBe(502);
    const recoveredRes = requireDefined(
      requestBRes as Response | null,
      "concurrent recovery response",
    );
    expect(recoveredRes.status).toBe(200);
    const recoveredData = (
      (await recoveredRes.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;

    // Order must stay PENDING_PAYMENT with its attached attempt and stock hold intact
    const persisted = requireDefined(
      await checkoutRepo.findOrderByNumber(recoveredData.orderNumber),
      "recovered order after delayed failure",
    );
    expect(persisted.orderStatus).toBe("PENDING_PAYMENT");
    expect(persisted.paymentStatus).toBe("UNPAID");
    expect(persisted.cancelReason).toBeNull();
    expect(persisted.payments).toHaveLength(1);
    expect(persisted.payments[0]?.status).toBe("PENDING");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooak.variantId },
        })
      ).stockQuantity,
    ).toBe(0);

    // Confirming the recovered intent succeeds cleanly without late-success refund
    const recoveredPi = requireDefined(
      persisted.payments[0]?.providerReference,
      "recovered payment intent",
    );
    const webhookRes = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: recoveredPi,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(webhookRes.status).toBe(200);

    const confirmed = await checkoutRepo.findOrderByNumber(
      recoveredData.orderNumber,
    );
    expect(confirmed?.orderStatus).toBe("CONFIRMED");
    expect(confirmed?.paymentStatus).toBe("PAID");
    expect(fakeGateway.getRefunds()).toHaveLength(0);
  });

  it("cancels a zero-payment order and releases stock on amount_too_small during crash recovery without canceling a concurrently recovered order (AC-8, AC-10)", async () => {
    // Part 1: zero-payment crash recovery hitting amount_too_small cancels with PAYMENT_FAILED and releases stock
    const buyerA = await createTestUser();
    const ooakA = await createTestProduct({
      title: "Zero Payment Recovery Amount Too Small Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerA.user.id, [
      { productId: ooakA.id, variantId: ooakA.variantId, quantity: 1 },
    ]);

    const initA = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(initA.status).toBe(200);
    const createdA = (
      (await initA.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderADb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdA.orderNumber),
      "order A for zero payment recovery",
    );
    await database.client.payment.deleteMany({
      where: { orderId: orderADb.id },
    });

    fakeGateway.setNextCreateError(
      new PaymentAmountTooSmallError("Amount must be at least $0.50."),
    );
    const failedRecoveryRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(failedRecoveryRes.status).toBe(422);
    expect(((await failedRecoveryRes.json()) as ErrorEnvelope).error.code).toBe(
      "AMOUNT_TOO_SMALL",
    );

    const afterFailedRecovery = requireDefined(
      await checkoutRepo.findOrderById(orderADb.id),
      "order A after amount_too_small recovery",
    );
    expect(afterFailedRecovery.orderStatus).toBe("CANCELLED");
    expect(afterFailedRecovery.cancelReason).toBe("PAYMENT_FAILED");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooakA.variantId },
        })
      ).stockQuantity,
    ).toBe(1);

    // Part 2: concurrent recovery attaches attempt 1 before another recovery request throws amount_too_small
    const buyerB = await createTestUser();
    const ooakB = await createTestProduct({
      title: "Zero Payment Concurrent Recovery Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerB.user.id, [
      { productId: ooakB.id, variantId: ooakB.variantId, quantity: 1 },
    ]);

    const initB = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(initB.status).toBe(200);
    const createdB = (
      (await initB.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderBDb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdB.orderNumber),
      "order B for concurrent zero payment recovery",
    );
    await database.client.payment.deleteMany({
      where: { orderId: orderBDb.id },
    });

    let concurrentRes: Response | null = null;
    fakeGateway.setCreateInterceptor(async (_input, _defaultCreate) => {
      fakeGateway.setCreateInterceptor(null);
      concurrentRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyerB.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });
      throw new PaymentAmountTooSmallError(
        "Simulated delayed amount_too_small",
      );
    });

    const failingRes = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(failingRes.status).toBe(422);
    expect(((await failingRes.json()) as ErrorEnvelope).error.code).toBe(
      "AMOUNT_TOO_SMALL",
    );

    const winnerRes = requireDefined(
      concurrentRes as Response | null,
      "concurrent zero payment winner response",
    );
    expect(winnerRes.status).toBe(200);
    const afterConcurrent = requireDefined(
      await checkoutRepo.findOrderById(orderBDb.id),
      "order B after concurrent zero payment recovery",
    );
    expect(afterConcurrent.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterConcurrent.cancelReason).toBeNull();
    expect(afterConcurrent.payments).toHaveLength(1);
    expect(afterConcurrent.payments[0]?.status).toBe("PENDING");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: ooakB.variantId },
        })
      ).stockQuantity,
    ).toBe(0);
  });

  it("does not cancel a renewed hold or newer active attempt when expiry observes a mismatched prior PaymentIntent (AC-9, AC-11)", async () => {
    const silentLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };

    // Part A: hold renewed during retrievePaymentIntent must not be cancelled as PAYMENT_MISMATCH
    const buyerA = await createTestUser();
    const pieceA = await createTestProduct({
      title: "Mismatch Race Renewed Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerA.user.id, [
      { productId: pieceA.id, variantId: pieceA.variantId, quantity: 1 },
    ]);

    const resA = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resA.status).toBe(200);
    const createdA = (
      (await resA.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderADb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdA.orderNumber),
      "order A for mismatch renewal race",
    );
    const paymentA1 = requireDefined(
      orderADb.payments[0],
      "payment A1 for mismatch renewal race",
    );

    fakeGateway.setIntentState(paymentA1.providerReference, {
      status: "succeeded",
      amountReceived: 50000,
    });

    let currentNow = new Date("2026-12-01T10:35:00.000Z");
    const sweepDeps = {
      checkout: checkoutRepo,
      gateway: fakeGateway,
      clock: { now: () => currentNow },
      logger: silentLogger,
    };

    fakeGateway.setRetrieveInterceptor(async (piId, defaultRetrieve) => {
      if (piId === paymentA1.providerReference) {
        fakeGateway.setRetrieveInterceptor(null);
        const reuseResult = await checkoutRepo.markOrderAndPaymentReused({
          orderId: orderADb.id,
          paymentId: paymentA1.id,
          expiresAt: new Date("2026-12-01T11:05:00.000Z"),
          notes: null,
          now: currentNow,
          staleFailureFingerprint: null,
        });
        expect(reuseResult.outcome).toBe("REUSED");
      }
      return defaultRetrieve();
    });

    const outcomeA = await expireSingleOrder(sweepDeps, orderADb.id);
    expect(outcomeA).toBe("SKIPPED");

    const afterA = requireDefined(
      await checkoutRepo.findOrderById(orderADb.id),
      "order A after mismatch renewal race",
    );
    expect(afterA.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterA.paymentStatus).toBe("UNPAID");
    expect(afterA.cancelReason).toBeNull();
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceA.variantId },
        })
      ).stockQuantity,
    ).toBe(0);

    // Part B: newer active attempt attached during retrievePaymentIntent must stay live and confirmable
    const buyerB = await createTestUser();
    const pieceB = await createTestProduct({
      title: "Mismatch Race Newer Attempt Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerB.user.id, [
      { productId: pieceB.id, variantId: pieceB.variantId, quantity: 1 },
    ]);

    currentNow = new Date("2026-12-01T10:00:00.000Z");
    const resB = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resB.status).toBe(200);
    const createdB = (
      (await resB.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderBDb = requireDefined(
      await checkoutRepo.findOrderByNumber(createdB.orderNumber),
      "order B for mismatch newer attempt race",
    );
    const paymentB1 = requireDefined(
      orderBDb.payments[0],
      "payment B1 for mismatch newer attempt race",
    );

    fakeGateway.setIntentState(paymentB1.providerReference, {
      status: "succeeded",
      amountReceived: 50000,
    });

    currentNow = new Date("2026-12-01T10:35:00.000Z");
    let newerPiId = "";

    fakeGateway.setRetrieveInterceptor(async (piId, defaultRetrieve) => {
      if (piId === paymentB1.providerReference) {
        fakeGateway.setRetrieveInterceptor(null);
        await checkoutRepo.markPaymentCancelled(paymentB1.id);
        const newerIntent = await fakeGateway.createPaymentIntent({
          amountMinor: 167000,
          currency: "BDT",
          paymentMethodTypes: ["card"],
          receiptEmail: buyerB.user.email,
          metadata: {
            orderId: orderBDb.id,
            orderNumber: orderBDb.orderNumber,
            userId: buyerB.user.id,
          },
          idempotencyKey: `order:${orderBDb.id}:pi:2`,
        });
        newerPiId = newerIntent.id;
        const recorded = await checkoutRepo.recordPaymentAttemptIfOrderPending({
          orderId: orderBDb.id,
          providerReference: newerIntent.id,
          amount: 1670,
          currency: "BDT",
          now: new Date(currentNow.getTime() + 1_000),
        });
        expect(recorded.outcome).toBe("RECORDED");
      }
      return defaultRetrieve();
    });

    const outcomeB = await expireSingleOrder(sweepDeps, orderBDb.id);
    expect(outcomeB).toBe("SKIPPED");
    expect(newerPiId).not.toBe("");

    const afterB = requireDefined(
      await checkoutRepo.findOrderById(orderBDb.id),
      "order B after mismatch newer attempt race",
    );
    expect(afterB.orderStatus).toBe("PENDING_PAYMENT");
    expect(afterB.paymentStatus).toBe("UNPAID");
    expect(afterB.cancelReason).toBeNull();
    const oldAttemptB = requireDefined(
      afterB.payments.find(
        (payment) => payment.providerReference === paymentB1.providerReference,
      ),
      "historical mismatched attempt B1",
    );
    expect(oldAttemptB.status).toBe("CANCELLED");
    expect(oldAttemptB.failureCode).toBe("PAYMENT_MISMATCH");
    const newAttemptB = requireDefined(
      afterB.payments.find(
        (payment) => payment.providerReference === newerPiId,
      ),
      "newer active attempt B2",
    );
    expect(newAttemptB.status).toBe("PENDING");
    expect(
      (
        await database.client.productVariant.findUniqueOrThrow({
          where: { id: pieceB.variantId },
        })
      ).stockQuantity,
    ).toBe(0);

    // Valid payment on the newer active attempt must still confirm the order
    const confirmNewer = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: newerPiId,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(confirmNewer.status).toBe(200);
    const confirmedB = requireDefined(
      await checkoutRepo.findOrderById(orderBDb.id),
      "order B after confirming newer attempt",
    );
    expect(confirmedB.orderStatus).toBe("CONFIRMED");
    expect(confirmedB.paymentStatus).toBe("PAID");
    expect(confirmedB.transactionId).toBe(newerPiId);
  });

  it("ignores partial, currency mismatched, and unknown refunds sharing a known PaymentIntent (AC-14)", async () => {
    const postSignedRefundWebhook = async (
      options: Parameters<
        FakeStripeGateway["buildSignedRefundWebhookPayload"]
      >[0],
    ): Promise<{ status: number; eventId: string }> => {
      const built = fakeGateway.buildSignedRefundWebhookPayload(options);
      createdWebhookEventIds.push(built.eventId);
      const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": built.signature,
        },
        body: built.payload,
      });
      return { status: res.status, eventId: built.eventId };
    };

    // Scenario A: cancelled order with tracked pending automatic refund ignores unknown refund ID sharing its PaymentIntent
    const buyerA = await createTestUser();
    const pieceA = await createTestProduct({
      title: "Refund Guard Tracked Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerA.user.id, [
      { productId: pieceA.id, variantId: pieceA.variantId, quantity: 1 },
    ]);

    const resA1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resA1.status).toBe(200);
    const orderA1 = (
      (await resA1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderA1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 for refund guard",
    );
    const piA1 = requireDefined(
      orderA1Db.payments[0]?.providerReference,
      "pi A1 for refund guard",
    );

    const resA2 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerA.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 44, Road 10, Banani",
        },
        expectedTotal: 1670,
      }),
    });
    expect(resA2.status).toBe(200);

    fakeGateway.setNextRefundOutcome({ status: "pending" });
    const lateA1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piA1,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(lateA1.status).toBe(200);

    const pendingA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "pending refund A1",
    );
    const trackedRefundId = requireDefined(
      pendingA1.payments[0]?.refundId,
      "tracked refund id A1",
    );

    // Attack A1: partial succeeded refund with an unknown refund ID sharing piA1 must be ignored
    const partialUnknownHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: "re_partial_manual_1",
      providerReference: piA1,
      amount: 50000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(partialUnknownHook.status).toBe(200);
    const partialUnknownEvt =
      await database.client.webhookEvent.findUniqueOrThrow({
        where: {
          provider_eventId: {
            provider: "STRIPE",
            eventId: partialUnknownHook.eventId,
          },
        },
      });
    expect(partialUnknownEvt.processedAt).not.toBeNull();

    const afterPartialUnknownA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 after partial unknown refund webhook",
    );
    expect(afterPartialUnknownA1.paymentStatus).toBe("UNPAID");
    expect(afterPartialUnknownA1.payments[0]?.refundId).toBe(trackedRefundId);
    expect(afterPartialUnknownA1.payments[0]?.refundStatus).toBe("PENDING");

    // Attack A2: unknown FULL succeeded refund sharing piA1 must NOT overwrite refundId or mark order REFUNDED
    const unknownFullHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: "re_unknown_manual_full_1",
      providerReference: piA1,
      amount: 167000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(unknownFullHook.status).toBe(200);

    const afterUnknownFullA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 after unknown full refund webhook",
    );
    expect(afterUnknownFullA1.paymentStatus).toBe("UNPAID");
    expect(afterUnknownFullA1.payments[0]?.refundId).toBe(trackedRefundId);
    expect(afterUnknownFullA1.payments[0]?.refundStatus).toBe("PENDING");

    // Attack A3: partial succeeded refund on the tracked refund ID itself must NOT mark order REFUNDED
    const partialTrackedHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: trackedRefundId,
      providerReference: piA1,
      amount: 50000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(partialTrackedHook.status).toBe(200);
    const afterPartialTrackedA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 after partial tracked refund webhook",
    );
    expect(afterPartialTrackedA1.paymentStatus).toBe("UNPAID");
    expect(afterPartialTrackedA1.payments[0]?.refundStatus).toBe("PENDING");

    // Attack A4: wrong currency on the tracked refund ID must NOT mark order REFUNDED
    const wrongCurrencyHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: trackedRefundId,
      providerReference: piA1,
      amount: 167000,
      currency: "usd",
      status: "succeeded",
    });
    expect(wrongCurrencyHook.status).toBe(200);
    const afterWrongCurrencyA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 after wrong currency refund webhook",
    );
    expect(afterWrongCurrencyA1.paymentStatus).toBe("UNPAID");
    expect(afterWrongCurrencyA1.payments[0]?.refundStatus).toBe("PENDING");

    // Legitimate full BDT update for the tracked automatic refund now succeeds cleanly
    const legitRefundHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: trackedRefundId,
      providerReference: piA1,
      amount: 167000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(legitRefundHook.status).toBe(200);
    const afterLegitA1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderA1.orderNumber),
      "order A1 after legitimate tracked refund webhook",
    );
    expect(afterLegitA1.paymentStatus).toBe("REFUNDED");
    expect(afterLegitA1.payments[0]?.refundId).toBe(trackedRefundId);
    expect(afterLegitA1.payments[0]?.refundStatus).toBe("SUCCEEDED");

    // Scenario B: cancelled UNPAID order with no tracked refund ignores an unknown refund sharing its PaymentIntent
    const buyerB = await createTestUser();
    const pieceB = await createTestProduct({
      title: "Refund Guard Untracked Cancelled Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerB.user.id, [
      { productId: pieceB.id, variantId: pieceB.variantId, quantity: 1 },
    ]);

    const resB1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resB1.status).toBe(200);
    const orderB1 = (
      (await resB1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderB1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB1.orderNumber),
      "order B1 for untracked refund guard",
    );
    const piB1 = requireDefined(
      orderB1Db.payments[0]?.providerReference,
      "pi B1 for untracked refund guard",
    );

    const resB2 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerB.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 55, Road 11, Mirpur",
        },
        expectedTotal: 1670,
      }),
    });
    expect(resB2.status).toBe(200);

    const untrackedCancelledHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: "re_untracked_manual_b",
      providerReference: piB1,
      amount: 167000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(untrackedCancelledHook.status).toBe(200);
    const afterUntrackedB1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderB1.orderNumber),
      "order B1 after untracked refund webhook",
    );
    expect(afterUntrackedB1.orderStatus).toBe("CANCELLED");
    expect(afterUntrackedB1.paymentStatus).toBe("UNPAID");
    expect(afterUntrackedB1.payments[0]?.refundId).toBeNull();
    expect(afterUntrackedB1.payments[0]?.refundStatus).toBeNull();

    // Scenario C: CONFIRMED PAID order ignores an out of band manual partial refund sharing its PaymentIntent
    const buyerC = await createTestUser();
    const pieceC = await createTestProduct({
      title: "Refund Guard Confirmed Paid Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerC.user.id, [
      { productId: pieceC.id, variantId: pieceC.variantId, quantity: 1 },
    ]);

    const resC = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerC.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resC.status).toBe(200);
    const orderC = (
      (await resC.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderCDb = requireDefined(
      await checkoutRepo.findOrderByNumber(orderC.orderNumber),
      "order C for paid manual refund guard",
    );
    const piC = requireDefined(
      orderCDb.payments[0]?.providerReference,
      "pi C for paid manual refund guard",
    );

    const paidC = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piC,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(paidC.status).toBe(200);

    const manualPartialPaidHook = await postSignedRefundWebhook({
      type: "refund.updated",
      refundId: "re_manual_paid_partial_c",
      providerReference: piC,
      amount: 50000,
      currency: "bdt",
      status: "succeeded",
    });
    expect(manualPartialPaidHook.status).toBe(200);
    const afterManualC = requireDefined(
      await checkoutRepo.findOrderByNumber(orderC.orderNumber),
      "order C after manual partial refund webhook",
    );
    expect(afterManualC.orderStatus).toBe("CONFIRMED");
    expect(afterManualC.paymentStatus).toBe("PAID");
    expect(afterManualC.payments[0]?.refundId).toBeNull();
    expect(afterManualC.payments[0]?.refundStatus).toBeNull();

    // Scenario D: legitimate automatic late success refund racing refund.updated ahead of confirmPayment DB persistence
    const buyerD = await createTestUser();
    const pieceD = await createTestProduct({
      title: "Refund Guard Early Auto Webhook Bear",
      productType: "ONE_OF_A_KIND",
      stockQuantity: 1,
    });
    await seedCartItems(buyerD.user.id, [
      { productId: pieceD.id, variantId: pieceD.variantId, quantity: 1 },
    ]);

    const resD1 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerD.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: VALID_BD_ADDRESS,
        expectedTotal: 1670,
      }),
    });
    expect(resD1.status).toBe(200);
    const orderD1 = (
      (await resD1.json()) as { data: CheckoutOrderCreateResponseDto }
    ).data;
    const orderD1Db = requireDefined(
      await checkoutRepo.findOrderByNumber(orderD1.orderNumber),
      "order D1 for early auto refund webhook race",
    );
    const piD1 = requireDefined(
      orderD1Db.payments[0]?.providerReference,
      "pi D1 for early auto refund webhook race",
    );

    const resD2 = await fetch(`${baseUrl}/api/checkout/orders`, {
      method: "POST",
      headers: authHeaders(buyerD.accessToken),
      body: JSON.stringify({
        currency: "BDT",
        shippingAddress: {
          ...VALID_BD_ADDRESS,
          streetAddress: "House 66, Road 12, Dhanmondi",
        },
        expectedTotal: 1670,
      }),
    });
    expect(resD2.status).toBe(200);

    let earlyAutoRefundId = "";
    fakeGateway.setNextRefundOutcome({ status: "pending" });
    fakeGateway.setRefundInterceptor(async (_piId, _key, defaultRefund) => {
      fakeGateway.setRefundInterceptor(null);
      const createdRefund = await defaultRefund();
      earlyAutoRefundId = createdRefund.id;
      const earlyHook = await postSignedRefundWebhook({
        type: "refund.updated",
        refundId: createdRefund.id,
        providerReference: piD1,
        amount: 167000,
        currency: "bdt",
        metadata: createdRefund.metadata,
        status: "succeeded",
      });
      expect(earlyHook.status).toBe(200);
      return createdRefund;
    });

    const lateD1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: piD1,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(lateD1.status).toBe(200);
    expect(earlyAutoRefundId).not.toBe("");

    const afterEarlyAutoD1 = requireDefined(
      await checkoutRepo.findOrderByNumber(orderD1.orderNumber),
      "order D1 after early auto refund race",
    );
    expect(afterEarlyAutoD1.orderStatus).toBe("CANCELLED");
    expect(afterEarlyAutoD1.paymentStatus).toBe("REFUNDED");
    expect(afterEarlyAutoD1.payments[0]?.refundId).toBe(earlyAutoRefundId);
    expect(afterEarlyAutoD1.payments[0]?.refundStatus).toBe("SUCCEEDED");
  });

  it("persists refund ID and failed reconciliation state on partial and wrong currency refunds during creation and status reconciliation (AC-14, AC-15)", async () => {
    const createReplacedOrder = async (
      title: string,
      replacementStreet: string,
    ): Promise<{
      accessToken: string;
      orderNumber: string;
      providerReference: string;
    }> => {
      const buyer = await createTestUser();
      const piece = await createTestProduct({
        title,
        productType: "ONE_OF_A_KIND",
        stockQuantity: 1,
      });
      await seedCartItems(buyer.user.id, [
        { productId: piece.id, variantId: piece.variantId, quantity: 1 },
      ]);

      const firstRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyer.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: VALID_BD_ADDRESS,
          expectedTotal: 1670,
        }),
      });
      expect(firstRes.status).toBe(200);
      const firstOrder = (
        (await firstRes.json()) as { data: CheckoutOrderCreateResponseDto }
      ).data;
      const firstDb = requireDefined(
        await checkoutRepo.findOrderByNumber(firstOrder.orderNumber),
        `order for ${title}`,
      );
      const pi = requireDefined(
        firstDb.payments[0]?.providerReference,
        `pi for ${title}`,
      );

      const replaceRes = await fetch(`${baseUrl}/api/checkout/orders`, {
        method: "POST",
        headers: authHeaders(buyer.accessToken),
        body: JSON.stringify({
          currency: "BDT",
          shippingAddress: {
            ...VALID_BD_ADDRESS,
            streetAddress: replacementStreet,
          },
          expectedTotal: 1670,
        }),
      });
      expect(replaceRes.status).toBe(200);

      return {
        accessToken: buyer.accessToken,
        orderNumber: firstOrder.orderNumber,
        providerReference: pi,
      };
    };

    // --- Scenario 1: Partial refund returned during refund creation ---
    const case1 = await createReplacedOrder(
      "Creation Partial Refund Bear",
      "House 11, Road 1, Banani",
    );
    const refundsBeforeCase1 = fakeGateway.getRefunds().length;
    fakeGateway.setNextRefundOutcome({
      status: "succeeded",
      amount: 50000,
    });
    const hook1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: case1.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(hook1.status).toBe(200);
    expect(fakeGateway.getRefunds().length).toBe(refundsBeforeCase1 + 1);
    const createdRefund1 = requireDefined(
      fakeGateway
        .getRefunds()
        .find((r) => r.providerReference === case1.providerReference),
      "created partial refund 1",
    );

    const db1 = requireDefined(
      await checkoutRepo.findOrderByNumber(case1.orderNumber),
      "db after partial creation refund",
    );
    expect(db1.orderStatus).toBe("CANCELLED");
    expect(db1.paymentStatus).toBe("UNPAID");
    expect(db1.payments[0]?.status).toBe("SUCCEEDED");
    expect(db1.payments[0]?.refundId).toBe(createdRefund1.refundId);
    expect(db1.payments[0]?.refundStatus).toBe("FAILED");
    expect(db1.payments[0]?.refundFailureReason).toBe(
      "refund_amount_or_currency_mismatch",
    );

    const status1Res = await fetch(
      `${baseUrl}/api/checkout/orders/${case1.orderNumber}`,
      { headers: authHeaders(case1.accessToken) },
    );
    expect(status1Res.status).toBe(200);
    const status1Dto = (
      (await status1Res.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(status1Dto.orderStatus).toBe("CANCELLED");
    expect(status1Dto.paymentStatus).toBe("UNPAID");
    expect(status1Dto.refundStatus).toBe("FAILED");

    // Duplicate payment_intent.succeeded webhook reuses the recorded refundId without creating a second refund
    const refundsBeforeRetry1 = fakeGateway.getRefunds().length;
    const retryHook1 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: case1.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(retryHook1.status).toBe(200);
    expect(fakeGateway.getRefunds().length).toBe(refundsBeforeRetry1);

    // --- Scenario 2: Wrong currency refund returned during refund creation ---
    const case2 = await createReplacedOrder(
      "Creation Wrong Currency Refund Bear",
      "House 22, Road 2, Banani",
    );
    fakeGateway.setNextRefundOutcome({
      status: "succeeded",
      currency: "USD",
    });
    const hook2 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: case2.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(hook2.status).toBe(200);
    const createdRefund2 = requireDefined(
      fakeGateway
        .getRefunds()
        .find((r) => r.providerReference === case2.providerReference),
      "created wrong currency refund 2",
    );

    const db2 = requireDefined(
      await checkoutRepo.findOrderByNumber(case2.orderNumber),
      "db after wrong currency creation refund",
    );
    expect(db2.orderStatus).toBe("CANCELLED");
    expect(db2.paymentStatus).toBe("UNPAID");
    expect(db2.payments[0]?.refundId).toBe(createdRefund2.refundId);
    expect(db2.payments[0]?.refundStatus).toBe("FAILED");
    expect(db2.payments[0]?.refundFailureReason).toBe(
      "refund_amount_or_currency_mismatch",
    );

    const status2Res = await fetch(
      `${baseUrl}/api/checkout/orders/${case2.orderNumber}`,
      { headers: authHeaders(case2.accessToken) },
    );
    expect(status2Res.status).toBe(200);
    const status2Dto = (
      (await status2Res.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(status2Dto.paymentStatus).toBe("UNPAID");
    expect(status2Dto.refundStatus).toBe("FAILED");

    // --- Scenario 3: Partial refund observed during status reconciliation of a PENDING refund ---
    const case3 = await createReplacedOrder(
      "Reconcile Partial Refund Bear",
      "House 33, Road 3, Gulshan",
    );
    fakeGateway.setNextRefundOutcome({ status: "pending" });
    const hook3 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: case3.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(hook3.status).toBe(200);
    const pendingDb3 = requireDefined(
      await checkoutRepo.findOrderByNumber(case3.orderNumber),
      "pending refund db 3",
    );
    const refundId3 = requireDefined(
      pendingDb3.payments[0]?.refundId,
      "pending refund id 3",
    );
    expect(pendingDb3.payments[0]?.refundStatus).toBe("PENDING");

    fakeGateway.setRefundState(refundId3, {
      status: "succeeded",
      amount: 50000,
    });

    const status3Res = await fetch(
      `${baseUrl}/api/checkout/orders/${case3.orderNumber}`,
      { headers: authHeaders(case3.accessToken) },
    );
    expect(status3Res.status).toBe(200);
    const status3Dto = (
      (await status3Res.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(status3Dto.orderStatus).toBe("CANCELLED");
    expect(status3Dto.paymentStatus).toBe("UNPAID");
    expect(status3Dto.refundStatus).toBe("FAILED");

    const db3 = requireDefined(
      await checkoutRepo.findOrderByNumber(case3.orderNumber),
      "db after partial reconcile refund",
    );
    expect(db3.paymentStatus).toBe("UNPAID");
    expect(db3.payments[0]?.refundId).toBe(refundId3);
    expect(db3.payments[0]?.refundStatus).toBe("FAILED");
    expect(db3.payments[0]?.refundFailureReason).toBe(
      "refund_amount_or_currency_mismatch",
    );

    // --- Scenario 4: Wrong currency refund observed during status reconciliation of a PENDING refund ---
    const case4 = await createReplacedOrder(
      "Reconcile Wrong Currency Refund Bear",
      "House 44, Road 4, Gulshan",
    );
    fakeGateway.setNextRefundOutcome({ status: "pending" });
    const hook4 = await postSignedWebhook({
      type: "payment_intent.succeeded",
      providerReference: case4.providerReference,
      amountReceived: 167000,
      currency: "BDT",
    });
    expect(hook4.status).toBe(200);
    const pendingDb4 = requireDefined(
      await checkoutRepo.findOrderByNumber(case4.orderNumber),
      "pending refund db 4",
    );
    const refundId4 = requireDefined(
      pendingDb4.payments[0]?.refundId,
      "pending refund id 4",
    );
    expect(pendingDb4.payments[0]?.refundStatus).toBe("PENDING");

    fakeGateway.setRefundState(refundId4, {
      status: "succeeded",
      currency: "USD",
    });

    const status4Res = await fetch(
      `${baseUrl}/api/checkout/orders/${case4.orderNumber}`,
      { headers: authHeaders(case4.accessToken) },
    );
    expect(status4Res.status).toBe(200);
    const status4Dto = (
      (await status4Res.json()) as { data: CheckoutOrderStatusDto }
    ).data;
    expect(status4Dto.orderStatus).toBe("CANCELLED");
    expect(status4Dto.paymentStatus).toBe("UNPAID");
    expect(status4Dto.refundStatus).toBe("FAILED");

    const db4 = requireDefined(
      await checkoutRepo.findOrderByNumber(case4.orderNumber),
      "db after wrong currency reconcile refund",
    );
    expect(db4.paymentStatus).toBe("UNPAID");
    expect(db4.payments[0]?.refundId).toBe(refundId4);
    expect(db4.payments[0]?.refundStatus).toBe("FAILED");
    expect(db4.payments[0]?.refundFailureReason).toBe(
      "refund_amount_or_currency_mismatch",
    );
  });
});
