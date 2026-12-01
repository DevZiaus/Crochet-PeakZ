import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import dotenv from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { expireStaleOrdersBatch } from "../../application/checkout/expire-orders.js";
import type { CheckoutLogger } from "../../application/checkout/ports.js";
import { JwtTokenService } from "../../infrastructure/auth/jwt-token-service.js";
import { PrismaCheckoutRepository } from "../../infrastructure/database/checkout.repository.js";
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
      cloudinaryCloudName: "demo",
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
});
