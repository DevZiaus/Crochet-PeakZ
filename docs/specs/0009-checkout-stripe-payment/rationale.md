# 0009. Checkout and Stripe payment: rationale

Decision record for [index.md](index.md). `/develop` does not need this file.

## Context

Slice 1 delivers the first end to end purchase on Crochet PeakZ. Customers can already register and sign in (spec 0005), browse products and variants (spec 0006), switch between BDT and USD (spec 0007), and build a server backed cart (spec 0008). The cart's Checkout button is currently disabled, and the store cannot take an order or a payment yet.

Forces shaping this decision:

- **Small, handmade inventory.** Many pieces have a stock of 1 (`ONE_OF_A_KIND`) or low single digit counts. Two shoppers can hold the same piece in their carts at once, so checkout must prevent overselling without letting casual browsers lock stock indefinitely.
- **Dual currency storefront, single gateway in Slice 1.** Shoppers browse and build carts in BDT or USD, and prices are hand set in both currencies. Domestic gateways (SSLCommerz and Cash on Delivery) and PayPal arrive in Slice 2 (features 11 and 12), and the full zone and per item shipping engine arrives in feature 13. Slice 1 needs a working checkout for both Bangladesh and international shoppers now, without painting Slice 2 into a corner.
- **Mandatory accounts and verified contact email.** Guest checkout is disallowed (spec 0005), and payment receipts and order updates rely on a valid email address.
- **Payment compliance (PCI DSS, SAQ A level) and PII.** Taking card payments triggers PCI DSS compliance. The platform must never touch, transmit, log, or store raw card numbers so it stays inside the lightest compliance level (SAQ A). Shipping and billing snapshots hold customer PII (name, phone, address) and money mutations require an immutable audit trail.
- **Clean Architecture and deployment portability.** Business rules belong in `domain/` with zero framework imports, external providers sit behind ports in `application/`, and tests never call live Stripe APIs. The app runs on any Node or Docker host with PostgreSQL only and no external job queue or scheduler.

Not deciding leaves Slice 1 unable to accept orders and risks building payment plumbing that breaks when PayPal, SSLCommerz, and Cash on Delivery arrive in Slice 2.

## Options considered

### Option 1: Server owned orders with a deferred PaymentIntent and the Stripe Payment Element (chosen)

The API owns cart validation, shipping, totals, order numbers, and a 30 minute stock hold. The browser renders the Stripe Payment Element on one `/checkout` page from a server quote (deferred intent mode) and asks the API to create the order and PaymentIntent only when the customer presses Pay. A signed, deduplicated webhook confirms payment, and an in process sweep expires unpaid orders.

**Pros**:

- Full control over dual currency totals, atomic stock reservation at the moment of Pay, and a checkout experience styled with `design.md`.
- Creates one `Payment` table, `WebhookEvent` table, and `PaymentGateway` port that PayPal, SSLCommerz, and Cash on Delivery reuse directly in Slice 2.
- Card data never touches Crochet PeakZ servers, keeping compliance at PCI DSS SAQ A.

**Cons**:

- Largest code and test surface in this slice: order state transitions, fingerprint reuse and replacement, webhook deduplication, an expiry sweep, and a late success refund path.

### Option 2: Hosted Stripe Checkout (redirect to stripe.com)

The API creates a Stripe Checkout Session from the server cart and redirects the shopper to Stripe's hosted page for address, shipping, and payment, then creates or confirms the order when the webhook arrives.

**Pros**:

- Smallest frontend build and fewest moving parts; Stripe handles form validation, wallets, and session expiry out of the box.

**Cons**:

- The shopper leaves the store onto a Stripe branded page, and Slice 2 gateways (PayPal, SSLCommerz, Cash on Delivery) cannot share that checkout screen, forcing a full checkout rebuild one slice later.
- Harder to tie custom address snapshots, order notes, and atomic stock reservation cleanly to our `Order` model before payment starts.

### Option 3: Stripe Checkout Sessions API with embedded Elements

Stripe manages the checkout session, line items, and session expiry inside an embedded container on `/checkout`, while the API mirrors completed sessions into `Order` and `OrderItem` rows on webhook.

**Pros**:

- Keeps the shopper on site with less custom intent reuse and expiry code than raw PaymentIntents.

**Cons**:

- Splits pricing, shipping, and expiry truth between PostgreSQL and Stripe's session model, and does not generalize to PayPal, SSLCommerz, or Cash on Delivery in Slice 2.

### Option 4: Eager PaymentIntent creation on checkout load or at a separate payment step

Create the `Order`, reserve stock, and open a Stripe PaymentIntent as soon as the shopper opens `/checkout` (or clicks a `Continue to payment` button), then mount the Payment Element with the real `clientSecret`.

**Pros**:

- Simpler client submit flow because the PaymentIntent already exists before the customer presses Pay.

**Cons**:

- Every shopper who opens payment reserves handmade and one of a kind stock for 30 minutes and creates abandoned `PENDING_PAYMENT` orders and intents, causing false out of stock errors for real buyers.

## Rationale

Option 1 fits the store's real forces best. Handmade and one of a kind inventory requires reserving stock inside an atomic PostgreSQL transaction, yet doing that before a shopper commits to paying (Option 4) lets window shoppers take unique pieces off the shelf. Deferred intent creation resolves both: the Payment Element renders immediately from a server quote, and the database only locks stock when Pay is pressed. Because Slice 2 adds PayPal, SSLCommerz, and Cash on Delivery on the same checkout page, owning the address, shipping, summary, and order lifecycle in our API (instead of Stripe Checkout in Options 2 and 3) avoids throwing away checkout one slice from now. Keeping card entry inside Stripe's Payment Element satisfies PCI DSS SAQ A without sacrificing brand continuity.

Supporting decisions made with the design:

- **One page stacked checkout over a multi step wizard**: keeps the summary and live total visible while filling address and card fields and cuts unnecessary back and forward state. Runner up: a three step wizard (`Address`, `Review`, `Pay`).
- **Single `GET /api/checkout?currency=&country=` read endpoint over split context and quote endpoints**: serves initial SSR and client requotes with one route, avoids duplicating the 250 country list on every payload (both tiers import `COUNTRIES` from `@crochet-peakz/shared`), and avoids internal SSR `POST` origin headers. Runner up: separate `GET /api/checkout` and `POST /api/checkout/quote`.
- **Client side empty cart redirect after visitor cart merge**: because `CartProvider` mounts in `(storefront)` rather than `(auth)`, deferring the redirect until any pending browser cart merge finishes ensures visitors arriving via `/login?next=/checkout` are never bounced to `/cart` prematurely. Runner up: redirecting on an empty server cart during SSR.
- **Crediting the customer's own `PENDING_PAYMENT` quantities when quoting checkout**: reserving stock on order creation while keeping `cart_items` would otherwise lock a customer out of retrying a declined card on a one of a kind or last unit piece. Runner up: cancelling the order immediately on every decline.
- **Charge in the active currency (BDT or USD) with migration seeded flat rate `ShippingZone` rows**: lets domestic and international customers buy in Slice 1 using the existing `ShippingZone` table (`Domestic BD` plus a wildcard `International` fallback) that feature 13 expands later; seeding the defaults idempotently in the migration SQL guarantees production works without dev `seed.ts`. Restricting Stripe `link` to `USD` (`["card"]` for `BDT`) avoids BDT presentment failures. Runner up: restricting Slice 1 to USD only or storing rates in `StoreSettings`.
- **Separate `Payment` and `WebhookEvent` tables**: gives multi attempt history for declines, retries, and future refunds, plus a durable audit log and unique event deduplication across gateways; `lastStripeEventCreatedAt` stops stale decline events from overwriting a fresh retry. Runner up: storing only `Order.transactionId` and relying on order status alone.
- **Daily `OrderNumberCounter` table (`Asia/Dhaka` day, `UPSERT ... RETURNING`)**: generates gap free `CP-YYMMDD-NNNN` numbers that reset each store day and never collide under concurrency, growing past 4 digits if volume exceeds 9999 orders in a day. Runner up: a global PostgreSQL sequence without daily reset.
- **Strict separation of DB transactions and Stripe network calls**: replacement cancels the old Stripe PaymentIntent _before_ the DB transaction replaces the order, and new PaymentIntent creation runs _after_ commit (compensating on failure); row locks are never held across external HTTP latency. Runner up: calling Stripe inside open DB transactions or replacing DB rows before Stripe confirms cancellation.
- **Sorted `variantId` updates and `carts` row lock without raw SQL partial indexes**: sorting `variantId` on both reservation and release eliminates multi item deadlocks, and enforcing one `PENDING_PAYMENT` order per user through the mandatory `carts` `SELECT ... FOR UPDATE` lock avoids `prisma migrate dev` drift from unsupported raw SQL partial indexes in later slices. Runner up: raw SQL partial unique index guarded manually in every future migration.
- **Canonical `SHA-256` `checkoutFingerprint` and `expectedTotal` drift check (409 `CHECKOUT_CHANGED`)**: retries reuse the exact same order and PaymentIntent (fetching `clientSecret` on demand, never persisting it), while any price edit or stock shortfall never charges an unexpected total. Runner up: always creating a new order or silently charging fresh server totals.
- **Per order in process 60 second expiry sweep plus lazy expiry**: fetching expired IDs unlocked and committing each order in its own short `FOR UPDATE SKIP LOCKED` transaction (confirming `succeeded` intents and pushing `processing` intents forward 5 minutes) prevents long locks and batch starvation with zero extra infrastructure. Runner up: holding one 50 row lock across Stripe calls, or adding `pg-boss`.
- **Guarded late success recovery (re reserve `EXPIRED`/`PAYMENT_FAILED` only, always refund `REPLACED`, no op on `PAID`/`REFUNDED`)**: closes the expiry race without double charging a replaced order or resurrecting an already refunded order on webhook retry. Runner up: flagging for manual admin refund only.
- **Full PaymentIntent reconcile on status read alongside webhooks**: handles `succeeded`, `requires_payment_method` failures (such as failed 3DS redirects), and `canceled` right away while keeping webhooks primary and stripping `payment_intent_client_secret` from the return URL on mount. Runner up: webhook only confirmation.
- **Raw body middleware scoped strictly to `/api/webhooks/stripe` before `express.json()`, routed straight to the API, and 15 second BFF proxy timeout for `/api/checkout`**: preserves exact webhook bytes without Next.js interference while keeping browser calls on the same origin proxy with headroom for Stripe latency. Runner up: relaying webhooks through Next.js or keeping the 5 second proxy timeout.
- **Runtime publishable key check and API driven `paymentMode` (`FakeStripeGateway` + `generateTestHeaderString`)**: honors the rule against calling live providers from tests while keeping CI `next build` and Playwright `next start` working without baking test flags into production bundles. Runner up: failing `next build` without keys or running `stripe-mock` in CI.
- **Clear only purchased `variantId` lines on confirmation without locking `carts`, and refresh `CartProvider` on `/checkout/complete`**: avoids lock order inversion, preserves abandoned carts and newly added lines, and clears the header badge right away. Runner up: clearing the whole cart on order creation.
- **Prefill from the account overlaid with the latest valid non `REPLACED` order address**: speeds up repeat orders without pulling feature 23 (address book) into Slice 1. Runner up: always showing a blank form.
- **Per user checkout rate limits behind an IP guard, and PII free payment logs**: stops rapid stock locking abuse while allowing 2 second completion polling, and keeps addresses, phone numbers, and client secrets out of application logs. Runner up: deferring checkout rate limits to feature 33.
