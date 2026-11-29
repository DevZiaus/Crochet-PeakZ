import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuthUser } from "@crochet-peakz/shared";
import { useSession } from "../../lib/auth/use-session";
import { SessionProvider } from "./session-provider";

const USER: AuthUser = {
  id: "0194f3e0-9999-7abc-8def-012345678901",
  name: "Nadia Rahman",
  email: "nadia@example.com",
  role: "CUSTOMER",
  avatarUrl: null,
  emailVerified: true,
};

const UPDATED_USER: AuthUser = {
  ...USER,
  name: "Nadia Updated",
};

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
}

function ConsumerA() {
  const { user, loading, signOut, refreshSession } = useSession();
  return (
    <div>
      <span data-testid="consumer-a">
        {loading ? "loading" : (user?.name ?? "signed-out")}
      </span>
      <button
        type="button"
        onClick={() => {
          void signOut();
        }}
      >
        Sign out A
      </button>
      <button
        type="button"
        onClick={() => {
          void refreshSession?.();
        }}
      >
        Refresh A
      </button>
    </div>
  );
}

function ConsumerB() {
  const { user, loading } = useSession();
  return (
    <span data-testid="consumer-b">
      {loading ? "loading" : (user?.name ?? "signed-out")}
    </span>
  );
}

let meCalls = 0;

beforeEach(() => {
  meCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url === "/api/auth/me") {
        meCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify(meCalls === 1 ? USER : UPDATED_USER), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url === "/api/auth/logout") {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SessionProvider", () => {
  it("shares one /api/auth/me read across consumers and propagates signOut and refreshSession (AC-12)", async () => {
    const user = userEvent.setup();
    render(
      <SessionProvider>
        <ConsumerA />
        <ConsumerB />
      </SessionProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("consumer-a")).toHaveTextContent(
        "Nadia Rahman",
      );
      expect(screen.getByTestId("consumer-b")).toHaveTextContent(
        "Nadia Rahman",
      );
    });
    expect(meCalls).toBe(1);

    await user.click(screen.getByRole("button", { name: "Sign out A" }));
    await waitFor(() => {
      expect(screen.getByTestId("consumer-a")).toHaveTextContent("signed-out");
      expect(screen.getByTestId("consumer-b")).toHaveTextContent("signed-out");
    });

    await user.click(screen.getByRole("button", { name: "Refresh A" }));
    await waitFor(() => {
      expect(screen.getByTestId("consumer-a")).toHaveTextContent(
        "Nadia Updated",
      );
      expect(screen.getByTestId("consumer-b")).toHaveTextContent(
        "Nadia Updated",
      );
    });
  });
});
