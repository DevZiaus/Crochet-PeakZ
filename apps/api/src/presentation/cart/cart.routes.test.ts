import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import type { ApiEnv } from "../../config/env.js";
import type {
  CartRepository,
  CartTransaction,
  PersistedCartItem,
} from "../../domain/ports/cart-repository.js";
import { JwtTokenService } from "../../infrastructure/auth/jwt-token-service.js";
import {
  InMemoryCatalogRepository,
  identityImageUrls,
  makeImage,
  makeProduct,
  makeVariant,
} from "../../test-support/catalog-fakes.js";
import { createCartRouter } from "./cart.routes.js";

const PROXY_SECRET = "test-cart-proxy-secret-0123456789";
const WEB_APP_URL = "http://web.test";

const PROD_STANDARD = "0194f3e0-1000-7abc-8def-012345678901";
const PROD_INACTIVE = "0194f3e0-1000-7abc-8def-012345678902";
const PROD_MISSING = "0194f3e0-1000-7abc-8def-012345678999";
const VAR_IN_STOCK = "0194f3e0-2000-7abc-8def-012345678901";
const VAR_LOW_STOCK = "0194f3e0-2000-7abc-8def-012345678902";
const VAR_ZERO_STOCK = "0194f3e0-2000-7abc-8def-012345678903";
const VAR_INACTIVE = "0194f3e0-2000-7abc-8def-012345678904";

const testEnv: ApiEnv = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 0,
  databaseUrl: "postgresql://unused",
  corsOrigins: [WEB_APP_URL],
  trustProxy: 1,
  jwtSecret: "test-jwt-secret",
  jwtRefreshSecret: "test-refresh-secret",
  proxySharedSecret: PROXY_SECRET,
  webAppUrl: WEB_APP_URL,
  resendApiKey: "",
  emailFrom: "test@example.com",
  contactEmail: "contact@example.com",
  contactEmailTransport: "log",
  r2PublicBaseUrl: "https://pub-demo.r2.dev",
  googleClient: { id: "google-test-id", secret: "google-test-secret" },
  facebookClient: { id: "facebook-test-id", secret: "facebook-test-secret" },
};

let server: Server;
let baseUrl: string;
let repository: InMemoryCatalogRepository;

beforeAll(async () => {
  repository = new InMemoryCatalogRepository();
  repository.products = [
    makeProduct({
      id: PROD_STANDARD,
      slug: "sunflower-bear",
      title: "Sunflower Bear",
      productType: "STANDARD",
      priceBdt: 1800,
      priceUsd: 22,
      images: [
        makeImage({
          id: "img-1",
          imageUrl: "products/bear",
          altText: "Bear photo",
          isPrimary: true,
        }),
      ],
      variants: [
        makeVariant({
          id: VAR_IN_STOCK,
          colorName: "Honey Gold",
          stockQuantity: 6,
          additionalPriceBdt: 100,
          additionalPriceUsd: 1,
        }),
        makeVariant({
          id: VAR_LOW_STOCK,
          colorName: "Sage",
          stockQuantity: 2,
        }),
        makeVariant({
          id: VAR_ZERO_STOCK,
          colorName: "Blush",
          stockQuantity: 0,
        }),
      ],
    }),
    makeProduct({
      id: PROD_INACTIVE,
      slug: "retired-scarf",
      title: "Retired Scarf",
      isActive: false,
      variants: [makeVariant({ id: VAR_INACTIVE, stockQuantity: 5 })],
    }),
  ];

  const cartRouter = createCartRouter({
    quote: {
      catalog: repository,
      imageUrls: identityImageUrls,
      clock: { now: () => new Date("2026-11-27T12:00:00.000Z") },
    },
    proxySharedSecret: PROXY_SECRET,
    webAppUrl: WEB_APP_URL,
    trustedProxyHops: 1,
  });

  const app = createApp(
    testEnv,
    () => Promise.resolve(true),
    undefined,
    undefined,
    undefined,
    cartRouter,
  );

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

describe("POST /api/cart/quote", () => {
  it("resolves live stock, lowering, out of stock, inactive, and missing lines", async () => {
    const res = await fetch(`${baseUrl}/api/cart/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": "198.51.100.1",
        origin: WEB_APP_URL,
      },
      body: JSON.stringify({
        lines: [
          {
            productId: PROD_STANDARD,
            variantId: VAR_LOW_STOCK,
            quantity: 5,
            addedAt: "2026-11-27T10:00:00.000Z",
          },
          {
            productId: PROD_STANDARD,
            variantId: VAR_IN_STOCK,
            quantity: 2,
            addedAt: "2026-11-27T11:00:00.000Z",
          },
          {
            productId: PROD_STANDARD,
            variantId: VAR_ZERO_STOCK,
            quantity: 1,
            addedAt: "2026-11-27T09:00:00.000Z",
          },
          {
            productId: PROD_INACTIVE,
            variantId: VAR_INACTIVE,
            quantity: 1,
            addedAt: "2026-11-27T08:00:00.000Z",
          },
          {
            productId: PROD_MISSING,
            variantId: "0194f3e0-2000-7abc-8def-012345678999",
            quantity: 1,
            addedAt: "2026-11-27T07:00:00.000Z",
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        lines: Array<{
          variantId: string;
          status: string;
          quantity: number;
          maxQuantity: number;
          unitPriceBdt: number | null;
          title: string | null;
        }>;
      };
    };

    expect(body.data.lines.map((line) => line.variantId)).toEqual([
      VAR_IN_STOCK,
      VAR_LOW_STOCK,
      VAR_ZERO_STOCK,
      VAR_INACTIVE,
      "0194f3e0-2000-7abc-8def-012345678999",
    ]);

    expect(body.data.lines[0]).toMatchObject({
      status: "OK",
      quantity: 2,
      maxQuantity: 6,
      unitPriceBdt: 1900,
    });
    expect(body.data.lines[1]).toMatchObject({
      status: "LOWERED",
      quantity: 2,
      maxQuantity: 2,
    });
    expect(body.data.lines[2]).toMatchObject({
      status: "OUT_OF_STOCK",
      maxQuantity: 0,
    });
    expect(body.data.lines[3]).toMatchObject({
      status: "UNAVAILABLE",
      title: "Retired Scarf",
      maxQuantity: 0,
    });
    expect(body.data.lines[4]).toMatchObject({
      status: "UNAVAILABLE",
      title: null,
      unitPriceBdt: null,
    });
  });

  it("rejects invalid payloads with 400 INVALID_CART", async () => {
    const res = await fetch(`${baseUrl}/api/cart/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": "198.51.100.2",
        origin: WEB_APP_URL,
      },
      body: JSON.stringify({
        lines: [
          { productId: "not-a-uuid", variantId: VAR_IN_STOCK, quantity: 1 },
        ],
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_CART");
  });

  it("enforces proxy secret (401) and origin (403)", async () => {
    const noSecret = await fetch(`${baseUrl}/api/cart/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: WEB_APP_URL,
      },
      body: JSON.stringify({ lines: [] }),
    });
    expect(noSecret.status).toBe(401);

    const badOrigin = await fetch(`${baseUrl}/api/cart/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proxy-secret": PROXY_SECRET,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ lines: [] }),
    });
    expect(badOrigin.status).toBe(403);
  });

  it("rate limits the 61st quote from one IP with 429 and Retry-After", async () => {
    const ip = "198.51.100.61";
    for (let i = 0; i < 60; i += 1) {
      const ok = await fetch(`${baseUrl}/api/cart/quote`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-proxy-secret": PROXY_SECRET,
          "x-proxy-client-ip": ip,
          origin: WEB_APP_URL,
        },
        body: JSON.stringify({ lines: [] }),
      });
      expect(ok.status).toBe(200);
    }

    const limited = await fetch(`${baseUrl}/api/cart/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": ip,
        origin: WEB_APP_URL,
      },
      body: JSON.stringify({ lines: [] }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

/** Minimal in memory `CartRepository` to exercise route validation and rate limits offline. */
class FakeCartRepository implements CartRepository {
  private readonly carts = new Map<
    string,
    {
      id: string;
      userId: string;
      lastMergedGuestCartId: string | null;
      updatedAt: Date;
      items: PersistedCartItem[];
    }
  >();

  constructor(private readonly catalog: InMemoryCatalogRepository) {}

  async withLockedCart<T>(
    userId: string,
    now: Date,
    work: (tx: CartTransaction) => Promise<T>,
  ): Promise<T> {
    let record = this.carts.get(userId);
    if (!record) {
      record = {
        id: `cart-${userId}`,
        userId,
        lastMergedGuestCartId: null,
        updatedAt: now,
        items: [],
      };
      this.carts.set(userId, record);
    }

    const active = record;
    const tx: CartTransaction = {
      cart: {
        id: active.id,
        userId: active.userId,
        lastMergedGuestCartId: active.lastMergedGuestCartId,
        updatedAt: active.updatedAt,
        items: [...active.items],
      },
      findCatalogSnapshots: (input) => this.catalog.findCartSnapshots(input),
      deleteAllItems: ({ touchUpdatedAt, now: nextNow }) => {
        active.items = [];
        if (touchUpdatedAt) {
          active.updatedAt = nextNow;
        }
        return Promise.resolve();
      },
      lowerItemQuantitiesSilently: (updates) => {
        for (const update of updates) {
          const item = active.items.find(
            (i) => i.variantId === update.variantId,
          );
          if (item) {
            item.quantity = update.quantity;
          }
        }
        return Promise.resolve();
      },
      upsertItem: (input) => {
        const existing = active.items.find(
          (i) => i.variantId === input.variantId,
        );
        if (existing) {
          existing.quantity = input.quantity;
        } else {
          active.items.push({
            id: `item-${input.variantId}`,
            productId: input.productId,
            variantId: input.variantId,
            quantity: input.quantity,
            createdAt: input.createdAt,
          });
        }
        active.updatedAt = input.now;
        return Promise.resolve();
      },
      updateItemQuantity: (input) => {
        const existing = active.items.find(
          (i) => i.variantId === input.variantId,
        );
        if (existing) {
          existing.quantity = input.quantity;
          active.updatedAt = input.now;
        }
        return Promise.resolve();
      },
      deleteItem: (input) => {
        const before = active.items.length;
        active.items = active.items.filter(
          (i) => i.variantId !== input.variantId,
        );
        if (active.items.length !== before) {
          active.updatedAt = input.now;
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      },
      applyMerge: (input) => {
        active.lastMergedGuestCartId = input.guestCartId;
        active.items = input.lines.map((line) => ({
          id: `item-${line.variantId}`,
          productId: line.productId,
          variantId: line.variantId,
          quantity: line.quantity,
          createdAt: line.addedAt,
        }));
        active.updatedAt = input.now;
        return Promise.resolve();
      },
    };

    return work(tx);
  }
}

describe("Account cart route validation and per-user rate limits (AC-16)", () => {
  let accountServer: Server;
  let accountBaseUrl: string;
  let tokens: JwtTokenService;

  const USER_VALIDATION = "0194f3e0-9000-7abc-8def-012345678901";
  const USER_READ_LIMIT = "0194f3e0-9000-7abc-8def-012345678902";
  const USER_READ_OTHER = "0194f3e0-9000-7abc-8def-012345678903";
  const USER_WRITE_LIMIT = "0194f3e0-9000-7abc-8def-012345678904";
  const USER_WRITE_OTHER = "0194f3e0-9000-7abc-8def-012345678905";

  let nowMs = 1_700_000_000_000;

  beforeAll(async () => {
    tokens = new JwtTokenService({
      jwtSecret: testEnv.jwtSecret,
      refreshSecret: testEnv.jwtRefreshSecret,
    });

    const fixedNow = new Date("2026-11-27T12:00:00.000Z");
    const cartRouter = createCartRouter({
      quote: {
        catalog: repository,
        imageUrls: identityImageUrls,
        clock: { now: () => fixedNow },
      },
      account: {
        carts: new FakeCartRepository(repository),
        imageUrls: identityImageUrls,
        clock: { now: () => fixedNow },
      },
      tokens,
      proxySharedSecret: PROXY_SECRET,
      webAppUrl: WEB_APP_URL,
      trustedProxyHops: 1,
      rateLimitNow: () => nowMs,
    });

    const app = createApp(
      testEnv,
      () => Promise.resolve(true),
      undefined,
      undefined,
      undefined,
      cartRouter,
    );

    await new Promise<void>((resolve) => {
      accountServer = app.listen(0, "127.0.0.1", () => {
        const address = accountServer.address() as AddressInfo;
        accountBaseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      accountServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  });

  it("rejects tampered tokens with 401 and malformed account bodies or UUID params with 400 INVALID_CART", async () => {
    const tampered = await fetch(`${accountBaseUrl}/api/cart`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        cookie: "cp_access=not.a.valid.jwt",
      },
    });
    expect(tampered.status).toBe(401);

    const token = await tokens.signAccessToken({
      sub: USER_VALIDATION,
      role: "CUSTOMER",
    });
    const headers = {
      "content-type": "application/json",
      "x-proxy-secret": PROXY_SECRET,
      "x-proxy-client-ip": "198.51.100.70",
      origin: WEB_APP_URL,
      cookie: `cp_access=${token}`,
    };

    const badAdd = await fetch(`${accountBaseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ productId: "bad", variantId: VAR_IN_STOCK }),
    });
    expect(badAdd.status).toBe(400);
    expect(
      ((await badAdd.json()) as { error: { code: string } }).error.code,
    ).toBe("INVALID_CART");

    const badPatchParam = await fetch(
      `${accountBaseUrl}/api/cart/items/not-a-uuid`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ quantity: 2 }),
      },
    );
    expect(badPatchParam.status).toBe(400);
    expect(
      ((await badPatchParam.json()) as { error: { code: string } }).error.code,
    ).toBe("INVALID_CART");

    const badPatchBody = await fetch(
      `${accountBaseUrl}/api/cart/items/${VAR_IN_STOCK}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ quantity: 11 }),
      },
    );
    expect(badPatchBody.status).toBe(400);
    expect(
      ((await badPatchBody.json()) as { error: { code: string } }).error.code,
    ).toBe("INVALID_CART");

    const badDeleteParam = await fetch(
      `${accountBaseUrl}/api/cart/items/not-a-uuid`,
      {
        method: "DELETE",
        headers,
      },
    );
    expect(badDeleteParam.status).toBe(400);
    expect(
      ((await badDeleteParam.json()) as { error: { code: string } }).error.code,
    ).toBe("INVALID_CART");

    const badMerge = await fetch(`${accountBaseUrl}/api/cart/merge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ guestCartId: "bad", lines: [] }),
    });
    expect(badMerge.status).toBe(400);
    expect(
      ((await badMerge.json()) as { error: { code: string } }).error.code,
    ).toBe("INVALID_CART");
  });

  it("enforces 120/min per-user rate limit on GET /api/cart without blocking other users", async () => {
    nowMs = 1_700_000_000_000;
    const tokenA = await tokens.signAccessToken({
      sub: USER_READ_LIMIT,
      role: "CUSTOMER",
    });
    const tokenB = await tokens.signAccessToken({
      sub: USER_READ_OTHER,
      role: "CUSTOMER",
    });

    for (let i = 0; i < 120; i += 1) {
      const ok = await fetch(`${accountBaseUrl}/api/cart`, {
        headers: {
          "x-proxy-secret": PROXY_SECRET,
          "x-proxy-client-ip": "198.51.100.80",
          cookie: `cp_access=${tokenA}`,
        },
      });
      expect(ok.status).toBe(200);
    }

    const limited = await fetch(`${accountBaseUrl}/api/cart`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": "198.51.100.80",
        cookie: `cp_access=${tokenA}`,
      },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    const otherUser = await fetch(`${accountBaseUrl}/api/cart`, {
      headers: {
        "x-proxy-secret": PROXY_SECRET,
        "x-proxy-client-ip": "198.51.100.80",
        cookie: `cp_access=${tokenB}`,
      },
    });
    expect(otherUser.status).toBe(200);
  });

  it("enforces shared 120/min per-user write limit across POST, PATCH, DELETE, and merge", async () => {
    nowMs = 1_700_000_000_000;
    const tokenA = await tokens.signAccessToken({
      sub: USER_WRITE_LIMIT,
      role: "CUSTOMER",
    });
    const tokenB = await tokens.signAccessToken({
      sub: USER_WRITE_OTHER,
      role: "CUSTOMER",
    });

    const headersFor = (token: string): Record<string, string> => ({
      "content-type": "application/json",
      "x-proxy-secret": PROXY_SECRET,
      "x-proxy-client-ip": "198.51.100.90",
      origin: WEB_APP_URL,
      cookie: `cp_access=${token}`,
    });

    // Mix across write endpoints inside one 120-request bucket
    const addRes = await fetch(`${accountBaseUrl}/api/cart/items`, {
      method: "POST",
      headers: headersFor(tokenA),
      body: JSON.stringify({
        productId: PROD_STANDARD,
        variantId: VAR_IN_STOCK,
      }),
    });
    expect(addRes.status).toBe(200);
    expect(((await addRes.json()) as { outcome: string }).outcome).toBe(
      "ADDED",
    );

    for (let i = 1; i < 118; i += 1) {
      const patchRes = await fetch(
        `${accountBaseUrl}/api/cart/items/${VAR_IN_STOCK}`,
        {
          method: "PATCH",
          headers: headersFor(tokenA),
          body: JSON.stringify({ quantity: 2 }),
        },
      );
      expect(patchRes.status).toBe(200);
    }

    const delItemRes = await fetch(
      `${accountBaseUrl}/api/cart/items/${VAR_IN_STOCK}`,
      {
        method: "DELETE",
        headers: headersFor(tokenA),
      },
    );
    expect(delItemRes.status).toBe(200);

    const mergeRes = await fetch(`${accountBaseUrl}/api/cart/merge`, {
      method: "POST",
      headers: headersFor(tokenA),
      body: JSON.stringify({
        guestCartId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
        lines: [],
      }),
    });
    expect(mergeRes.status).toBe(200);

    // 121st write (DELETE /api/cart) shares the same write bucket -> 429
    const limitedWrite = await fetch(`${accountBaseUrl}/api/cart`, {
      method: "DELETE",
      headers: headersFor(tokenA),
    });
    expect(limitedWrite.status).toBe(429);
    expect(Number(limitedWrite.headers.get("retry-after"))).toBeGreaterThan(0);

    // User B is unaffected
    const otherWrite = await fetch(`${accountBaseUrl}/api/cart`, {
      method: "DELETE",
      headers: headersFor(tokenB),
    });
    expect(otherWrite.status).toBe(200);
  });
});
