# e2e

## Overview

Playwright end to end suite for Crochet PeakZ. Each spec drives a real Chromium browser (desktop and mobile projects) against the built Next.js web app, the real Express API through the web proxy, and a seeded PostgreSQL database. The tests prove user flows from screen to database, while unit and integration tests own the exact rows and headers.

## Key files

| File                           | Owns                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `e2e/*.spec.ts`                | Suites for auth, cart, catalog, checkout, contact, and currency                                              |
| `e2e/support/auth-database.ts` | `AuthDatabase` fixtures: creates and removes test users, writes token hashes, tracks fake Stripe webhook IDs |
| `e2e/tsconfig.json`            | Standalone typecheck for `e2e/` and `playwright.config.ts` (root `typecheck:e2e` and `lint:e2e` use it)      |
| `playwright.config.ts`         | Boots API and web servers, sets test env overrides, sends artifacts to the OS temp dir, desktop and mobile   |
| `.github/workflows/ci.yml`     | CI env values, migration and seed steps, and the `npx playwright test` run                                   |

## Commands

```bash
# Run every spec from the repo root (needs a migrated, seeded PostgreSQL).
# Stop `npm run dev` first: the suite never reuses running servers.
npx playwright test

# Typecheck the specs and config
npm run typecheck:e2e

# Lint the specs and config
npm run lint:e2e
```

## Conventions

- **Own servers only**: `playwright.config.ts` sets `reuseExistingServer: false` for both API and web and builds and starts them fresh. The suite stops if a dev server holds port 3000 or 4000, so the test env overrides always apply.
- **Isolation**: the API gets `CONTACT_EMAIL_TRANSPORT=log` and both servers get `STRIPE_TRANSPORT=fake` and `R2_PUBLIC_BASE_URL=https://pub-test.r2.dev`. Drive checkout outcomes with the fake payment form and `POST /api/test-support/stripe/events`, never live Stripe. Never call live Google or Facebook; auth specs use fake provider values and the seeded accounts.
- **Fixtures**: `AuthDatabase.open()` connects using `DATABASE_URL` from `apps/api/.env`. Create accounts through it and always call `close()`, which deletes test orders, refresh tokens and users, restores stock, and removes tracked fake webhook events.
- **Timestamps**: `pg` serializes a JavaScript `Date` in the server local zone, but Prisma reads `timestamp(3)` as UTC. `AuthDatabase` writes UTC text; reuse that helper instead of passing a raw `Date`.
- **Serial runs**: `workers: 1` and `fullyParallel: false` because every spec shares one database. CI enables one retry and `forbidOnly`.
- **Artifacts off repo**: `outputDir` points to `crochet-peakz-playwright` in the OS temp directory because traces or screenshots inside the repo trigger dev server rebuilds and reload loops.
- **New startup env**: when the API or web adds a required startup variable, add test safe values in `playwright.config.ts` `webServer.env` and in the CI End to end tests step.

## Related specs

- [0005 Customer auth](../../docs/specs/0005-customer-auth/index.md)
- [0006 Product catalog storefront](../../docs/specs/0006-product-catalog-storefront/index.md)
- [0007 Currency switcher](../../docs/specs/0007-currency-switcher/index.md)
- [0008 Shopping cart](../../docs/specs/0008-shopping-cart/index.md)
- [0009 Checkout and Stripe payment](../../docs/specs/0009-checkout-stripe-payment/index.md)

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite._
