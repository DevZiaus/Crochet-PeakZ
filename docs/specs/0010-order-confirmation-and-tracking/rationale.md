# 0010. Order confirmation and tracking: rationale

## Context

Crochet PeakZ finished checkout and Stripe payment in Spec 0009, which left a minimal starter confirmation screen at `/checkout/complete?order=<orderNumber>` showing only line items, basic totals, and a payment banner. That starter screen stops short of a complete post purchase experience: it omits the shipping address, order notes, payment method, product thumbnails, and estimated delivery dates, and its polling loop stalls on "Confirming payment" if a customer revisits the page after an order advances past `CONFIRMED`.

Customers also have no way to look up an order after leaving the confirmation screen. The database schema already defines the nine order lifecycle stages (`PENDING_PAYMENT`, `CONFIRMED`, `PROCESSING`, `HANDCRAFTING`, `READY_TO_SHIP`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `REFUNDED`) plus `courierName` and `trackingNumber` columns, and `StoreSettings` stores shipping policy defaults, yet no customer facing route, API, or status history exists to surface them.

Three project constraints shape the design. First, Crochet PeakZ requires mandatory customer accounts (Spec 0005), so every order belongs to an authenticated user and private addresses must not leak to signed out visitors. Second, crochet pieces carry product specific handmade lead times (`Product.leadTimeDays`) alongside domestic Bangladesh and international shipping windows, and store settings can change at any time, meaning delivery promises must stay accurate for past orders. Third, three planned features build directly on this data later: Feature 19 (Admin order management), Feature 22 (Customer dashboard and order history), and Feature 27 (Transactional email system). This slice must deliver the full Slice 1 confirmation and tracking loop without overbuilding those later features or painting them into a schema corner.

## Options considered

### Option 1: Dedicated customer orders API, snapshotted delivery and media fields, and append only status events

Upgrade `/checkout/complete` into a full receipt, add `/track-order` (lookup plus latest 10 personal orders) and `/orders/<orderNumber>` (six stage stepper, status log, courier card, and full receipt) backed by dedicated authenticated `/api/orders` routes behind the Next.js proxy. Snapshot `estimatedDeliveryMin` and `estimatedDeliveryMax` on `Order` at confirmation and `productSlug` and `imageKey` on `OrderItem` at creation, add optional `trackingUrl`, and record every transition in an append only `order_status_events` table.

**Pros**:

- Clean domain boundary between Stripe checkout orchestration (`/api/checkout`) and post purchase customer reads (`/api/orders`), giving Feature 22 a direct endpoint to extend with pagination later.
- Snapshotted delivery dates, slugs, and R2 keys keep historical receipts faithful even after store policies change or products are edited.
- Append only `order_status_events` supplies real stage timestamps now and directly serves Feature 19 admin updates without another migration.
- Keeps addresses and order contents private behind mandatory authentication while allowing admins to inspect any order by number for quick support.

**Cons**:

- Adds one database table, five nullable columns, a migration backfill, and reverse proxy routing rules for `/api/orders`.
- Requires every order mutation path (now and in Feature 19) to write an `OrderStatusEvent` atomically inside its transaction.

### Option 2: Extend `/api/checkout/orders` only, compute delivery live, and skip status history

Avoid new API namespaces and tables by adding a list route under `/api/checkout/orders`, computing estimated delivery text dynamically from `StoreSettings` on every read, joining `Product` live for thumbnails, and displaying only the current `Order.orderStatus` without stage timestamps.

**Pros**:

- Zero schema migration and no reverse proxy changes in `deploy/Caddyfile` or `deploy/nginx.conf.example`.
- Fastest initial build for Slice 1.

**Cons**:

- Any future edit to `shipping_policy` or a product's `leadTimeDays` silently rewrites promised delivery dates on past customer orders.
- Leaves Feature 19 and Feature 22 without a status history table, forcing a harder retroactive migration later when production orders already exist.
- Mixes post purchase tracking and order lists into the checkout namespace, where rate limits, polling reconciliation, and ownership rules serve a different purpose.

### Option 3: Public order lookup by order number plus email with hardcoded courier URL templates

Allow signed out visitors to look up any order on `/track-order` by entering an order number and matching email address (returning a masked summary without street address), and derive clickable shipment links from hardcoded URL templates for major Bangladesh and international couriers instead of storing `trackingUrl`.

**Pros**:

- Works when a customer checks an order on a device where they are not signed in.
- Produces clickable carrier links automatically whenever an admin enters only `courierName` and `trackingNumber`.

**Cons**:

- Contradicts the mandatory account model in Spec 0005 and introduces a public unauthenticated lookup surface that needs stricter anti brute force controls and dual masked versus full DTO shapes.
- Hardcoded courier URL templates break silently whenever regional carriers (such as Pathao, Steadfast, or RedX) change URL formats or when an unlisted courier is used, sending customers to dead tracking pages.

## Rationale

Option 1 fits every constraint in Context without pulling Feature 19, Feature 22, or Feature 27 into Slice 1. Because every buyer already has a verified account under Spec 0005, gating `/track-order` and `/orders/<orderNumber>` behind the existing Next.js session proxy avoids exposing customer data to unauthenticated probing while displaying full, unmasked order receipts immediately. Allowing signed in `ADMIN` users to open any order on `/orders/<orderNumber>` (while keeping `GET /api/orders` scoped to personal orders and hiding owner only checkout retry actions) gives store operators immediate support visibility until Feature 19 ships `/admin/orders`.

Snapshotting `estimatedDeliveryMin` and `estimatedDeliveryMax` in `Asia/Dhaka` store calendar dates at confirmation (and storing R2 object keys on `OrderItem` rather than raw URLs) solves a real day 180 failure mode: store shipping policies, product lead times, slugs, and media domains change over time, yet a customer's receipt must reflect what was promised when they paid. Storing an explicit, `https://` validated `trackingUrl` avoids fragile courier URL guesswork while still giving customers a copyable tracking number whenever only `courierName` and `trackingNumber` are set. Finally, introducing `order_status_events` and the `/api/orders` namespace now lays a clean relational backbone that Feature 19 and Feature 22 extend in place instead of rewriting.
