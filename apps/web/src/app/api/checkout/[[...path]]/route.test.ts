// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "./route";

process.env.API_INTERNAL_URL = "http://api.test/api";
process.env.PROXY_SHARED_SECRET = "test-secret-0123456789";
process.env.WEB_APP_URL = "http://web.test";

const ORDER_NUMBER = "CP-261201-0001";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

const calls: FetchCall[] = [];
const originalStripeTransport = process.env["STRIPE_TRANSPORT"];

function cookieOf(init?: RequestInit): string {
  return new Headers(init?.headers).get("cookie") ?? "";
}

const fetchMock = vi.fn(
  (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });

    if (url.endsWith("/auth/refresh")) {
      const headers = new Headers();
      headers.append(
        "set-cookie",
        "cp_access=new-access; Max-Age=900; Path=/; HttpOnly; SameSite=Lax",
      );
      headers.append(
        "set-cookie",
        "cp_refresh=new-refresh; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax",
      );
      return new Response(JSON.stringify({ id: "user-1" }), {
        status: 200,
        headers,
      });
    }

    if (url.endsWith("/test-support/stripe/events")) {
      return new Response(JSON.stringify({ received: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (cookieOf(init).includes("cp_access=new-access")) {
      return new Response(
        JSON.stringify({ data: { orderNumber: ORDER_NUMBER } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        error: { message: "Sign in to continue.", statusCode: 401 },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  },
);

beforeEach(() => {
  calls.length = 0;
  fetchMock.mockClear();
  delete process.env["STRIPE_TRANSPORT"];
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalStripeTransport === undefined) {
    delete process.env["STRIPE_TRANSPORT"];
  } else {
    process.env["STRIPE_TRANSPORT"] = originalStripeTransport;
  }
});

describe("checkout proxy allowlist, limits, refresh, and test-events gate", () => {
  it("forwards GET /api/checkout, POST /api/checkout/orders, and GET /api/checkout/orders/:orderNumber with proxy headers (AC-16)", async () => {
    const quoteRes = await GET(
      new NextRequest("http://web.test/api/checkout?currency=USD&country=CA", {
        headers: {
          cookie: "cp_access=new-access",
          "x-forwarded-for": "203.0.113.10",
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.headers.get("cache-control")).toBe("no-store");
    expect(calls[0]?.url).toBe(
      "http://api.test/api/checkout?currency=USD&country=CA",
    );
    expect(new Headers(calls[0]?.init?.headers).get("x-proxy-secret")).toBe(
      "test-secret-0123456789",
    );

    const createRes = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          cookie: "cp_access=new-access",
          "content-type": "application/json",
        },
        body: JSON.stringify({ currency: "BDT", expectedTotal: 1970 }),
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(createRes.status).toBe(200);
    expect(new URL(calls[1]?.url ?? "").pathname).toBe("/api/checkout/orders");

    const statusRes = await GET(
      new NextRequest(`http://web.test/api/checkout/orders/${ORDER_NUMBER}`, {
        headers: { cookie: "cp_access=new-access" },
      }),
      { params: Promise.resolve({ path: ["orders", ORDER_NUMBER] }) },
    );
    expect(statusRes.status).toBe(200);
    expect(new URL(calls[2]?.url ?? "").pathname).toBe(
      `/api/checkout/orders/${ORDER_NUMBER}`,
    );
  });

  it("refreshes and replays once on 401 for GET and POST /api/checkout/orders (AC-1, AC-16)", async () => {
    const getRes = await GET(
      new NextRequest("http://web.test/api/checkout", {
        headers: { cookie: "cp_refresh=old-refresh" },
      }),
      { params: Promise.resolve({}) },
    );
    expect(getRes.status).toBe(200);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/checkout",
      "/api/auth/refresh",
      "/api/checkout",
    ]);
    expect(getRes.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cp_access=new-access"),
        expect.stringContaining("cp_refresh=new-refresh"),
      ]),
    );

    calls.length = 0;
    const payload = JSON.stringify({ currency: "BDT", expectedTotal: 1970 });
    const postRes = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          cookie: "cp_refresh=old-refresh",
          "content-type": "application/json",
        },
        body: payload,
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(postRes.status).toBe(200);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/checkout/orders",
      "/api/auth/refresh",
      "/api/checkout/orders",
    ]);
    expect(calls[2]?.init?.body).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(calls[2]?.init?.body as ArrayBuffer)).toBe(
      payload,
    );
  });

  it("rejects non allowlisted paths and malformed order numbers with 404 without hitting upstream (AC-16)", async () => {
    const badOrder = await GET(
      new NextRequest("http://web.test/api/checkout/orders/not-an-order", {
        headers: { cookie: "cp_access=new-access" },
      }),
      { params: Promise.resolve({ path: ["orders", "not-an-order"] }) },
    );
    expect(badOrder.status).toBe(404);

    const getOrdersRoot = await GET(
      new NextRequest("http://web.test/api/checkout/orders", {
        headers: { cookie: "cp_access=new-access" },
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(getOrdersRoot.status).toBe(404);

    const postRoot = await POST(
      new NextRequest("http://web.test/api/checkout", {
        method: "POST",
        headers: { origin: "http://web.test" },
      }),
      { params: Promise.resolve({}) },
    );
    expect(postRoot.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("rejects writes above 16 KB with 413 and foreign or missing origin with 403 (AC-16)", async () => {
    const oversized = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          "content-type": "application/json",
        },
        body: "x".repeat(16 * 1024 + 1),
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(oversized.status).toBe(413);

    const foreignOrigin = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(foreignOrigin.status).toBe(403);

    const missingOrigin = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(missingOrigin.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("relays Retry-After on 429 and returns 502 with checkout unavailable copy when upstream fails (AC-16)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { message: "Too many requests", statusCode: 429 },
            }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "55",
              },
            },
          ),
        ),
      ),
    );

    const rateLimited = await POST(
      new NextRequest("http://web.test/api/checkout/orders", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          cookie: "cp_access=new-access",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ["orders"] }) },
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("55");

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("connect ECONNREFUSED"))),
    );

    const unavailable = await GET(
      new NextRequest("http://web.test/api/checkout", {
        headers: { cookie: "cp_access=new-access" },
      }),
      { params: Promise.resolve({}) },
    );
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).toEqual({
      error: {
        message: "The checkout service did not answer. Try again.",
        statusCode: 502,
      },
    });
  });

  it("forwards POST /api/checkout/test-events only when STRIPE_TRANSPORT=fake (AC-17, AC-19)", async () => {
    const blockedRes = await POST(
      new NextRequest("http://web.test/api/checkout/test-events", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          cookie: "cp_access=new-access",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          orderNumber: ORDER_NUMBER,
          outcome: "succeeded",
        }),
      }),
      { params: Promise.resolve({ path: ["test-events"] }) },
    );
    expect(blockedRes.status).toBe(404);
    expect(calls).toHaveLength(0);

    process.env["STRIPE_TRANSPORT"] = "fake";
    const allowedRes = await POST(
      new NextRequest("http://web.test/api/checkout/test-events", {
        method: "POST",
        headers: {
          origin: "http://web.test",
          cookie: "cp_access=new-access",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          orderNumber: ORDER_NUMBER,
          outcome: "succeeded",
        }),
      }),
      { params: Promise.resolve({ path: ["test-events"] }) },
    );
    expect(allowedRes.status).toBe(200);
    expect(new URL(calls[0]?.url ?? "").pathname).toBe(
      "/api/test-support/stripe/events",
    );
  });
});
