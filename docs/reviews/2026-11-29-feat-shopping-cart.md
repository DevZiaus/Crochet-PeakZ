# Review, feat/shopping-cart, 2026-11-29

**Reviewed by**: GLM-5.3-Flash (zai-org/GLM-5.3-Flash) · author on Gemini 4 Hydrogen
**Scope**: 74 files (70 tracked diff files + 4 untracked test files), branch `feat/shopping-cart` vs `main` (merge base `4dc8079`, includes uncommitted working-tree changes)
**Verdict**: Approve with nits

> This fresh pass supersedes the earlier review previously stored at this path.

## Summary

The branch implements spec 0008 end to end: shared cart contracts, a pure domain rule set, a row-locked Prisma cart repository, seven Express endpoints behind the proxy guard, the parameterized `api-proxy` extraction, a Zustand guest cart with persist/expiry/corrupt-reset, the hybrid `CartProvider` with merge and sign-out transitions, the drawer and `/cart` UI, reverse-proxy routing (Caddy/nginx 16 KB `/api/cart` caps match `CART_MAX_BODY_BYTES`), and a genuinely broad test suite (unit, PostgreSQL integration with concurrency, component, Playwright + axe). No blockers or majors found. The two minors are edge-case client behaviors: a dead refresh session during merge wipes the browser cart the spec promised to keep, and an in-flight cart GET can transiently revert a just-applied mutation in the UI.

## Minor

### 🟡 Dead refresh session during merge clears the browser cart the spec says to keep, `apps/web/src/components/cart/cart-provider.tsx:248` (with `:457-476`)

**Problem**: When `POST /api/cart/merge` fails with 401 (the proxy's one refresh attempt already failed, so the session is genuinely unrecoverable), `handleUnauthorized` (`:248-257`) calls `refreshSession()`; `/api/auth/me` resolves null, `activeUserId` flips to null, and the signed-out transition effect runs `useGuestCartStore.getState().clearGuestCart()` (`:463`), wiping the visitor lines the merge was supposed to fold in. The merge error path itself is correct (`:384-387` keeps the cart per AC-11) — it is the resulting session transition that destroys it.

**Why it matters**: AC-11 promises "a failed merge keeps [the browser cart] and retries on the next load". Those visitor picks are permanently lost — they were never persisted server-side and the client discards them. Trigger is narrow (refresh token must die exactly around sign-in/merge; mainline failures like 409/500/network keep the cart), and there is no wrong-charge or security impact, hence Minor rather than Major.

**Fix suggestion**: In the signed-out transition (`:457-476`), do not clear the guest store when a merge/auth failure is in flight — e.g. have `handleUnauthorized` flag the cause and let the transition only reset account state, preserving local lines; or clear the guest cart only after a merge has explicitly succeeded.

### 🟡 In-flight cart GET can revert a just-applied mutation in the UI, `apps/web/src/components/cart/cart-provider.tsx:275` / `:305`

**Problem**: `quoteCurrentGuestCart` and `loadAccountCart` guard stale responses with `requestId !== requestCounterRef.current`, but mutations (`addItem`, `setItemQuantity`, `removeItem` `:866`, `clearCart` `:904`) never bump `requestCounterRef` (only bump sites: `:275`, `:305`, `:352`, `:457`). A GET issued before a successful write — e.g. the `/cart` mount revalidation at `apps/web/src/components/cart/cart-page-content.tsx:51-55` — resolves after the write, passes its staleness check, and overwrites the store with the pre-mutation snapshot.

**Why it matters**: A shopper who clicks +/−/remove while the page-level GET is in flight sees the line snap back to its old quantity until the next revalidation. Server state stays correct and any later mutation response or focus revalidation self-heals, so this is display-only and transient.

**Fix suggestion**: Bump `requestCounterRef.current` (or a per-user epoch) at the start of every mutation so any GET in flight at mutation time is discarded.

## Nit

### 🔵 `/cart` first paint issues a duplicate account-cart fetch, `apps/web/src/components/cart/cart-page-content.tsx:51-55`

The provider's mount effect already loads (or merges) the account cart for the header badge/drawer, and `/cart` additionally calls `refreshCart()` on mount. The `requestId` guard discards the first response cleanly, but the extra round trip briefly re-triggers the revalidating state. Consider skipping the page-level refresh when the provider load is still in flight.

### 🔵 `CartError` lives in the application layer but is thrown by infrastructure, `apps/api/src/infrastructure/database/cart.repository.ts:14`

Infra importing from application is a legal direction (outer→inner), and the presentation layer maps `CartError` to 409/404/401 correctly. Still, the error type is raised by the repository itself (`:187`, `:355`), so declaring it in `domain/ports/` next to the repository interfaces would read cleaner under the dependency rule.

### 🔵 mergeLines folds a visitor quantity into an unavailable existing line without an adjustment entry, `apps/api/src/domain/cart/rules.ts:459-465`

When a visitor line matches an existing account line whose product is now inactive/out of stock, the visitor quantity is dropped and only `adjustedVariants` is touched — no `CartAdjustment` is pushed. This is deliberate and commented (the line stays in the cart with its own status badge so the shopper can remove it), and the badge conveys the outcome, but the merge API reports nothing for that variant, so the client cannot distinguish "merged cleanly" from "visitor quantity discarded".

### 🔵 `npm run format:check` fails repo-wide (527 files)

Prettier reports issues across the whole tree, including files untouched by this branch (`playwright.config.ts`, `README.md`, `tsconfig.base.json`), and git warns "LF will be replaced by CRLF" throughout — this looks like a pre-existing line-ending/config situation on Windows checkouts rather than something this branch introduced. It does explain why the lint/format items in `docs/specs/0008-shopping-cart/verify.md` were left unchecked; worth a follow-up `--write` pass and a repo `eol` policy decision outside this review.

## Verified non-findings

- Cart route rate limits key on `req.auth.userId`; `requireAuth` runs before the limiter in every route definition, so the null-key skip in `rate-limit.ts` never applies to these routes.
- `app.ts` mounts the 16 KB JSON parser for `/api/cart` before the 1 MB global parser — correct precedence; global JSON limit unchanged.
- Merge idempotency via `guestCartId` + `INSERT ... ON CONFLICT DO NOTHING` is enforced by integration tests, including the parallel-first-POST stock-1 case without P2002.
- Header cart icon renders only inside `CartProvider` via `useOptionalCart` (AC-3); `/cart` metadata is `robots: noindex` and `proxy.ts` adds `/cart` to `NOINDEX_PATHS` (AC-4/AC-17).
- `api-proxy` extraction preserves the auth-route behavior (bounded body read, refresh-once-replay, `no-store`), and `shouldRefreshOn401` skips the quote endpoint.

## Strengths

- **Spec fidelity**: all 18 ACs are traceable to tests — outcome ordering (UNAVAILABLE before CART_FULL/AT_LIMIT), SQL `CHECK (quantity BETWEEN 1 AND 10)`, lazy 30-day expiry, per-user isolation, proxy guard, noindex — with the integration suite running against real PostgreSQL including a concurrency case.
- **Clean layering**: domain rules are pure functions with zero external imports; infrastructure implements ports; no ORM or framework code in domain/application.
- **Security posture**: timing-safe proxy secret comparison, Origin check on non-GET/HEAD, strict Zod validation on every payload, layered rate limits (quote 60/min per IP, reads/writes 120/min per user), HttpOnly cookie relay through the proxy.
- **Client hardening**: guest cart persists without prices, skips hydration mismatches, resets on corruption, expires after 30 days, and falls back to memory; `api-proxy` caps body reads and replays refresh exactly once.
- **Coverage breadth**: unit (domain + shared), routes, integration, component (`cart.test.tsx` 1082 lines, plus the four untracked test files for the page route, session provider, API client, and labels), and E2E with axe-core in light and dark themes.
