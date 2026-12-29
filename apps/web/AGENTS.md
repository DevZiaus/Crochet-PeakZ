# apps/web

## Overview

Next.js 16 (App Router, React 19) frontend for Crochet PeakZ. Serves the customer facing storefront, admin dashboard, and all UI. Styled with Tailwind CSS v4 and Shadcn UI components, themed by the design system in `design.md`.

The web app builds with `output: "standalone"` so it runs on any Node.js host or container. Vercel remains a supported managed option. See `docs/deployment.md`.

## Stack

- **Framework**: Next.js 16.4 (App Router), React 19
- **Styling**: Tailwind CSS v4 (PostCSS plugin), DM Sans + Playfair Display fonts
- **Validation**: Zod (shared schemas from `@crochet-peakz/shared`)
- **State**: Zustand (visitor browser cart persisted in `localStorage`)
- **Path alias**: `@/*` maps to `./src/*`

## Commands

```bash
# Dev server (port 3000)
npm run dev --workspace=@crochet-peakz/web

# Build (builds shared first, emits .next/standalone server)
npm run build:shared && npm run build --workspace=@crochet-peakz/web

# Start (production, from a full checkout; Docker uses the standalone server)
npm run start --workspace=@crochet-peakz/web

# Typecheck
npm run typecheck --workspace=@crochet-peakz/web

# Lint
npm run lint --workspace=@crochet-peakz/web

# Test
npm run test --workspace=@crochet-peakz/web
```

## Key files

| File                                        | Owns                                                                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/layout.tsx`                        | Root layout: HTML shell, fonts, metadata base, title template, icons, and theme color                                                        |
| `src/app/(storefront)/`                     | Public storefront: home, shop, product detail, collections, cart, about, contact, privacy, data deletion, and loading/error/not found states |
| `src/app/health/route.ts`                   | `/health` liveness probe for containers and reverse proxies                                                                                  |
| `src/app/(auth)/`                           | Six auth screens: sign in, register, verify email, forgot password, reset password, OAuth result                                             |
| `src/app/(storefront)/checkout/`            | One page `/checkout` and `/checkout/complete` polling page with their loading states                                                         |
| `src/lib/api-proxy/index.ts`                | Shared same origin BFF proxy helper: bounded body read, origin check, cookie relay, and one time 401 refresh and replay                      |
| `src/app/api/auth/[...path]/route.ts`       | Same origin auth proxy: cookie relay, one time refresh, and replay                                                                           |
| `src/app/api/cart/[[...path]]/route.ts`     | Same origin cart proxy: 16 KB body cap, path allow list, and 401 refresh on account routes                                                   |
| `src/app/api/contact/route.ts`              | Same origin contact proxy: 20 KB body cap, trusted hop client IP forwarding, and API relay                                                   |
| `src/app/api/checkout/[[...path]]/route.ts` | Same origin checkout proxy: 16 KB body cap, path allow list, 15 second timeout, and one time 401 refresh                                     |
| `src/app/api/orders/[[...path]]/route.ts`   | Same origin orders proxy: GET only, single safe segment, 15 second timeout, and one time 401 refresh                                         |
| `src/components/orders/`                    | Track order lookup, order detail, stepper, status log, shipment card, status badge, copyable value, and receipt                              |
| `src/lib/orders/`                           | Orders API client, server read, and display helpers (dates, status, stepper projection, safe tracking URL)                                   |
| `src/app/admin/`                            | Admin layout with the server side role guard                                                                                                 |
| `src/components/auth/session-provider.tsx`  | Shared client `SessionProvider` over `/api/auth/me` for `AuthMenu` and `CartProvider`                                                        |
| `src/components/auth/`                      | Auth forms, OAuth buttons, password input, header menu, and route guards                                                                     |
| `src/components/cart/`                      | `CartProvider`, cart drawer, `/cart` page content, merge banner, clear dialog, and skeletons                                                 |
| `src/components/checkout/`                  | Checkout form, Stripe and fake payment sections, and `/checkout/complete` polling                                                            |
| `src/components/catalog/`                   | Catalog filters, mobile drawer, sort, pagination, gallery, purchase panel, and error states                                                  |
| `src/components/currency/`                  | Currency provider, header dropdown, and mobile drawer radio control                                                                          |
| `src/lib/auth/`                             | Server session helper, client session hook, cookies, and the auth API wrapper                                                                |
| `src/lib/cart/`                             | Zustand persisted visitor cart store (`cp_cart`, 30 day expiry), cart API client, and UI labels                                              |
| `src/lib/checkout/`                         | Checkout API client, server read, payment mode and publishable key checks, and Stripe appearance tokens                                      |
| `src/lib/catalog/`                          | Server catalog client, URL search parsing, catalog labels, JSON-LD, and variant selection                                                    |
| `src/lib/currency/`                         | Currency cookie parsing, server reader, Server Action, and display labels                                                                    |
| `src/test/`                                 | Vitest setup: `jest-dom` matchers, `server-only` and `next/navigation` mocks, plus the `match-media` helper                                  |
| `src/proxy.ts`                              | Route guard, auth refresh, and security headers                                                                                              |
| `src/app/globals.css`                       | Design tokens (light + `[data-theme="dark"]`), Tailwind imports                                                                              |
| `design.md`                                 | Design system reference: tokens, type scale, component APIs, a11y rules                                                                      |
| `src/components/ui/`                        | Shadcn UI primitives (Button, Input, Dialog, and the rest)                                                                                   |
| `src/components/`                           | Composed components built on the primitives                                                                                                  |
| `next.config.ts`                            | Standalone output, monorepo tracing root, image allowlist (`*.r2.dev` plus optional custom R2 host)                                          |
| `eslint.config.mjs`                         | ESLint config (Next.js preset)                                                                                                               |
| `.env.local` / `.env.local.example`         | Build-time `NEXT_PUBLIC_*` variables and `R2_PUBLIC_BASE_URL`                                                                                |

## Conventions

- **App Router**: all pages live under `src/app/` using file system routing. Layouts, pages, loading, and error boundaries follow Next.js conventions.
- **No default exports** (project rule), except where Next.js requires them: `layout.tsx`, `page.tsx`, `loading.tsx`, `error.tsx`, `not-found.tsx`, `route.ts` handlers use named exports, and `next.config.ts` must use a default export.
- **TypeScript**: standalone tsconfig (does not extend `tsconfig.base.json`), uses bundler module resolution, `strict: true`, `noUncheckedIndexedAccess: true`. Tests typecheck through a separate `tsconfig.test.json`; `npm run typecheck` runs both.
- **Shared package**: import types, schemas, and constants from `@crochet-peakz/shared`. It resolves to compiled JavaScript in `packages/shared/dist`; root scripts build it first.
- **Design system**: build all UI to `design.md` (tokens, type scale, component APIs, accessibility rules); token values live in CSS (`src/app/globals.css`). Primitives live in `src/components/ui/`, composed components in `src/components/`; a composed component imports from `ui/`, never the reverse. Every color resolves to a token, never a raw hex or Tailwind default.
- **Radix imports**: import primitives from the umbrella `radix-ui` package (`import { Dialog } from "radix-ui"`), never from individual `@radix-ui/react-*` packages. The umbrella is the only Radix runtime dependency.
- **Auth calls**: the browser never calls the API directly. Auth requests go through `/api/auth/*` route handlers, which forward cookies, the proxy secret, and the resolved visitor IP (`x-proxy-client-ip`), refresh once on a 401, and replay. Server components read the session through `src/lib/auth/session.ts`.
- **Catalog calls**: server components call `src/lib/catalog/api.ts`; the client uses `API_INTERNAL_URL`, caches reads for 60 seconds, caches a 404 lookup as a value, and aborts after 10 seconds. The browser never calls the catalog API directly.
- **Catalog URLs**: the shop state lives in URL search params. The web drops unknown categories, types, prices, sorts, and pages before calling the API; the API rejects malformed queries with 400. Canonical URLs normalize the filter state.
- **Contact calls**: browser submissions target `POST /api/contact` (served directly by Express behind the one origin reverse proxy, or relayed by `src/app/api/contact/route.ts` with a 20 KB byte cap, `TRUSTED_PROXY_HOPS`-aware `X-Forwarded-For` resolution, and optional `x-proxy-client-ip` when `PROXY_SHARED_SECRET` is set).
- **Cart calls and state**: browser cart requests go through `/api/cart/[[...path]]` (16 KB cap, one time refresh on 401 except `/quote`). Visitors persist only `productId`, `variantId`, `quantity`, and `addedAt` in Zustand (`cp_cart`, `skipHydration: true`, 30 day expiry); signed in customers use server carts synced across tabs via `BroadcastChannel("cp_cart")` and `visibilitychange`, driven by shared `SessionProvider`.
- **Checkout calls and state**: browser checkout requests go through `/api/checkout/[[...path]]` (16 KB cap, path allow list, 15 second timeout, one time refresh on 401, and `POST test-events` only when `STRIPE_TRANSPORT=fake`). `/checkout` and `/checkout/complete` require any signed in role in `src/proxy.ts`, are `noindex`, and strip Stripe return parameters from the URL. The API decides the payment mode; the Payment Element mounts only for `stripe` and a positive total, and the publishable key is read at runtime.
- **Order tracking calls and pages**: browser order requests go through `/api/orders/[[...path]]` (GET only, 15 second timeout, one time refresh on 401, single safe segment). `/track-order` and `/orders/<orderNumber>` require any signed in role in `src/proxy.ts`, are `noindex`, and render the six stage stepper, `Status updates` log, shipment card, and status banners from shared labels in `@crochet-peakz/shared`. Order amounts always show in `Order.currency`, and external tracking links render only for validated `https://` URLs with `target="_blank" rel="noopener noreferrer"`.
- **Currency**: the `(storefront)` layout reads `cp_currency` once through `src/lib/currency/server.ts` (`getActiveCurrency()`, BDT default, USD when set) and passes it to `CurrencyProvider`; `setCurrency` in `src/lib/currency/actions.ts` is the only writer, and client components read `useCurrency()`.
- **Auth screens**: the six screens live under `(auth)`, follow `design.md`, and set `robots: { index: false }`; the proxy adds an `X-Robots-Tag` header.
- **Route protection**: `src/proxy.ts` sends signed out visitors to `/login?next=<path>`, and the admin layout checks the role on the server before rendering.
- **Environment**: `NEXT_PUBLIC_*` values are inlined at build time. Changing `NEXT_PUBLIC_API_URL` requires a rebuild, not only a restart. Server side `API_INTERNAL_URL` and `WEB_APP_URL` are read by `src/lib/catalog/env.ts`; production boot fails if either is missing. `src/instrumentation.ts` also validates auth env, `TRUSTED_PROXY_HOPS`, and the Stripe publishable key at Node server startup. `R2_PUBLIC_BASE_URL` is read at build time by `next.config.ts` to add a custom R2 image domain to `next/image` remote patterns (`*.r2.dev` is always allowed); changing it requires rebuilding the web app.
- **Deployment**: the root `Dockerfile` `web` target runs the standalone server on `PORT`/`HOSTNAME`. One-origin reverse proxy deployments use `NEXT_PUBLIC_API_URL=/api`.
- **Brand assets**: `BrandLogo` (`src/components/brand-logo.tsx`) renders `public/logo.webp` with the two tone wordmark in the storefront header, footer, and auth layout; `AdminLayout` renders `public/logo.webp` inline in the admin sidebar and mobile header; the home page hero (`src/app/(storefront)/page.tsx`) renders `public/logo-square.webp` directly via `next/image`. The remaining logo variants in `public/` (`logo.png`, `logo-square.png`, `logo.jpg`, `logo-square.jpg`) are intentionally retained for future brand use; do not remove them as unused.

## Agent skills

- [nextjs-app-router](.agents/skills/nextjs-app-router/): App Router routing, route handlers, data fetching, and caching conventions for work in this workspace

Declined for shopping cart (spec 0008): Zustand (`mindrally/skills@zustand-state-management` · `yonatangross/orchestkit@zustand-patterns` · `fusengine/claude-plugins@nextjs-zustand` · `wshobson/agents@react-state-management` · `lobehub/lobehub@zustand`)

## Related specs

- [0001 Stack and architecture](../../docs/specs/0001-stack-and-architecture/index.md)
- [0003 Design system and UI foundation](../../docs/specs/0003-design-system/index.md)
- [0004 Platform-agnostic deployment](../../docs/specs/0004-platform-agnostic-deployment/index.md)
- [0006 Product catalog storefront](../../docs/specs/0006-product-catalog-storefront/index.md)
- [0007 Currency switcher](../../docs/specs/0007-currency-switcher/index.md)
- [0008 Shopping cart](../../docs/specs/0008-shopping-cart/index.md)
- [0009 Checkout and Stripe payment](../../docs/specs/0009-checkout-stripe-payment/index.md)
- [0010 Order confirmation and tracking](../../docs/specs/0010-order-confirmation-and-tracking/index.md)

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
