// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

process.env.API_INTERNAL_URL = "http://api.test/api";
process.env.PROXY_SHARED_SECRET = "test-secret-0123456789";
process.env.WEB_APP_URL = "http://web.test";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

const calls: FetchCall[] = [];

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

    if (cookieOf(init).includes("cp_access=new-access")) {
      return new Response(
        JSON.stringify(
          url.endsWith("/orders")
            ? { orders: [] }
            : { data: { orderNumber: "CP-261227-0001" } },
        ),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        },
      );
    }

    return new Response(
      JSON.stringify({
        error: { message: "Sign in to continue.", statusCode: 401 },
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      },
    );
  },
);

function context(path: string[]) {
  return { params: Promise.resolve({ path }) };
}

beforeEach(() => {
  calls.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("orders BFF proxy", () => {
  it("forwards GET /api/orders and /api/orders/:orderNumber with proxy headers, no-store, and refresh on 401", async () => {
    const listRes = await GET(
      new NextRequest("http://web.test/api/orders", {
        headers: {
          cookie: "cp_access=expired-token; cp_refresh=refresh-token",
          "x-forwarded-for": "203.0.113.10",
        },
      }),
      context([]),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listCall = calls.find((call) => call.url.endsWith("/orders"));
    expect(listCall?.url).toBe("http://api.test/api/orders");
    expect(new Headers(listCall?.init?.headers).get("x-proxy-secret")).toBe(
      "test-secret-0123456789",
    );
    expect(new Headers(listCall?.init?.headers).get("cookie")).toContain(
      "cp_access=expired-token",
    );
    expect(listRes.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cp_access=new-access"),
        expect.stringContaining("cp_refresh=new-refresh"),
      ]),
    );

    calls.length = 0;
    const detailRes = await GET(
      new NextRequest("http://web.test/api/orders/CP-261227-0001", {
        headers: { cookie: "cp_access=new-access" },
      }),
      context(["CP-261227-0001"]),
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.headers.get("cache-control")).toBe("no-store");
    expect(calls[0]?.url).toBe("http://api.test/api/orders/CP-261227-0001");
  });

  it("rejects non GET methods, traversal, and extra segments before calling the API", async () => {
    const postRes = await GET(
      new NextRequest("http://web.test/api/orders", {
        method: "HEAD",
        headers: { cookie: "cp_access=new-access" },
      }),
      context([]),
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("cache-control")).toBe("no-store");

    for (const path of [
      ["..", "orders"],
      ["CP-261227-0001", "extra"],
      ["bad_order"],
      ["a".repeat(65)],
    ]) {
      const res = await GET(
        new NextRequest("http://web.test/api/orders", {
          headers: { cookie: "cp_access=new-access" },
        }),
        context(path),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
