# Deployment

Crochet PeakZ is a decoupled app: a Next.js web server, an Express API, and
PostgreSQL. Nothing in the runtime depends on Vercel, Heroku, or any other
platform. Vercel and Heroku remain supported options, but Docker Compose is the
reference self-hosted deployment.

```
Browser ──► reverse proxy (optional) ──► web (Next.js, :3000)
                   │                         └──► /api/auth/*, /api/cart*, /api/checkout*, /api/orders* ──► api (Express, :4000)
                   └──► /api/webhooks/* & other /api/* ─────────────────────────────────────► api (Express, :4000)

api ──► PostgreSQL
```

## Portability contract

These are the rules the code follows so a host only has to provide Node.js and
environment variables:

- The API reads `PORT` and `HOST` and listens on `0.0.0.0` by default.
- The web server is built with `output: "standalone"`. The Docker image copies
  the standalone server plus `.next/static` and `public`, so it runs without
  `next start` or the full monorepo.
- All shared code is compiled to JavaScript before the API starts. Production
  does not rely on transpiling TypeScript from a workspace at runtime.
- No filesystem persistence is assumed. Uploads go to Cloudflare R2.
- No provider SDK is used for hosting. TLS, proxying, and process supervision
  are deployment concerns.
- Every secret and URL comes from an environment variable.
- Health endpoints exist for container and load balancer probes.

## Quick start with Docker Compose

```bash
cp .env.docker.example .env
# The API refuses to start on placeholder or short secrets, so generate real
# values and paste them in (each command prints a fresh value):
openssl rand -hex 32   # JWT_SECRET
openssl rand -hex 32   # JWT_REFRESH_SECRET (must differ from JWT_SECRET)
openssl rand -hex 32   # PROXY_SHARED_SECRET
openssl rand -hex 32   # POSTGRES_PASSWORD
# Then fill in the real RESEND_API_KEY, EMAIL_FROM, the four OAuth values,
# and the three Stripe values (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
# NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY).
# OAuth variables are required even when you only use email and password sign in.

docker compose up -d --build
```

Both the `api` and `web` containers run with `NODE_ENV=production` and validate
their required variables at startup, so a placeholder in any auth field or any
of the three Stripe variables (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`), not just `POSTGRES_PASSWORD`, makes the
stack exit immediately. See [Stripe checkout and payments](#stripe-checkout-and-payments-api-and-web)
and [Stripe Dashboard setup](#stripe-dashboard-setup) for keys and webhook setup.

That starts:

| Service | Default URL           | Notes                                 |
| ------- | --------------------- | ------------------------------------- |
| web     | http://localhost:3000 | Next.js standalone server             |
| api     | http://localhost:4000 | Express API, `/api/health`            |
| db      | internal `db:5432`    | PostgreSQL 18, persisted in `db-data` |

Migrations run on API start because `RUN_MIGRATIONS=true` in the example env.
For several API replicas, set it to `false` and run migrations once per release:

```bash
docker compose run --rm api npm run db:deploy --workspace=@crochet-peakz/api
```

Check the running services:

```bash
curl http://localhost:4000/api/health
curl http://localhost:4000/api/health/ready
curl http://localhost:3000/health
```

Stop the stack with `docker compose down`. Add `-v` only when you intentionally
want to delete the database volume.

The web and API ports are published on loopback only. The web proxy trusts the
client address headers that an edge proxy adds, and the raw API trusts the
forwarded headers from the edge or web proxy, so do not expose port 3000 or port
4000 to another machine directly. For public traffic, run the Caddy profile or
put Nginx in front and do not publish either port beyond loopback. Set
`TRUST_PROXY` (API) and `TRUSTED_PROXY_HOPS` (web) to match how many trusted
proxies append to `X-Forwarded-For` in front of each service (`1` behind Caddy,
Nginx, or Vercel alone; `2` behind Cloudflare plus an appending origin proxy).
Auth and web-proxied contact requests also carry `x-proxy-client-ip` paired with
`x-proxy-secret`, so intermediate server-to-server router hops (for example
Vercel to Render) do not shift the visitor IP. With no edge proxy at all (the
API or web port reachable directly), honest browsers without forged headers
collapse every rate limit bucket (for both auth and the contact form) to one
`unknown` client, so those limits become per instance global instead of per
client. Put a proxy in front when you want per client limits.

## One origin with a reverse proxy

Using one origin avoids CORS and keeps auth cookies first-party. Rebuild the web
image when `NEXT_PUBLIC_API_URL` changes because Next.js inlines it at build
time.

```bash
# .env
NEXT_PUBLIC_API_URL=/api
CORS_ORIGIN=https://shop.example.com
TRUST_PROXY=1
DOMAIN=shop.example.com

# Customer auth: the same secret on both services, and the public origin the
# browser uses. The web container reaches the API over the compose network.
API_INTERNAL_URL=http://api:4000/api
PROXY_SHARED_SECRET=<same value as the API>
WEB_APP_URL=https://shop.example.com

docker compose --profile proxy up -d --build
```

The optional Caddy service in `docker-compose.yml` terminates TLS, sends
`/api/auth/*`, `/api/cart`, `/api/cart/*`, `/api/checkout`, `/api/checkout/*`, `/api/orders`, and `/api/orders/*`
(16 KB body cap for cart, checkout, and orders) to the web server so the Next.js proxy can
add the shared secret and relay session cookies, sends `/api/webhooks/*` (1 MB,
raw body untouched) and other `/api/*` requests directly to the API, and sends
everything else to the web server. `deploy/Caddyfile` is the configuration. For
Nginx, start from `deploy/nginx.conf.example`.

> **Behind Cloudflare CDN on a VPS:** restrict inbound ports `80` and `443` on
> the VPS firewall to Cloudflare's published IP ranges (or use Cloudflare Tunnel
> / Authenticated Origin Pulls). Otherwise a caller can bypass Cloudflare and
> forge `X-Forwarded-For` or `CF-Connecting-IP` directly against Caddy or Nginx.
> See [Cloudflare CDN](#cloudflare-cdn) below for hop settings.

If the web and API are on different origins, set `NEXT_PUBLIC_API_URL` to the
absolute API URL and list the web origin in `CORS_ORIGIN`:

```bash
NEXT_PUBLIC_API_URL=https://api.example.com/api
CORS_ORIGIN=https://shop.example.com,https://preview.example.com
```

Wildcards are rejected because the API enables credentialed CORS.

## Managed platforms

### Vercel (frontend)

- Root Directory: repository root (not `apps/web`).
- Install Command: `npm ci`
- Build Command: `npm run build:shared && npm run build --workspace=@crochet-peakz/web`
- Output Directory: `apps/web/.next`
- Node.js: 24.x
- Environment: `NEXT_PUBLIC_API_URL=https://api.example.com/api`,
  `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, the auth proxy variables
  (`API_INTERNAL_URL`, `PROXY_SHARED_SECRET`, `WEB_APP_URL`,
  `TRUSTED_PROXY_HOPS`), and `R2_PUBLIC_BASE_URL` when product images use a
  custom R2 domain (rebuild when it changes).
- Vercel builds from the repository root, so the shared workspace package is available.

### Heroku (backend)

The Node.js buildpack path works without Docker:

- `heroku-postbuild` builds the shared package and the API.
- `Procfile` declares the release migration and the web process.
- Config vars: `DATABASE_URL`, `CORS_ORIGIN`, `NODE_ENV=production`,
  `TRUST_PROXY=1` (Heroku terminates TLS at its router), the required auth and
  catalog variables (`JWT_SECRET`, `JWT_REFRESH_SECRET`, `PROXY_SHARED_SECRET`,
  `WEB_APP_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `FACEBOOK_APP_ID`,
  `FACEBOOK_APP_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`,
  `R2_PUBLIC_BASE_URL`), and Stripe keys (`STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`; see [Stripe Dashboard setup](#stripe-dashboard-setup)).

Docker hosts can use the `api` target instead:

```bash
docker build --target api -t crochet-api .
```

Heroku Container Registry builds the final stage of a Dockerfile rather than a
selected target, so use the Node.js buildpack above or build and push the `api`
target from CI.

Any host that can run a Docker image or a Node process works the same way:
Render, Fly.io, Railway, a VPS, or Kubernetes. Point the platform at the `api`
or `web` target and provide the environment variables below.

### Cloudflare CDN

When Cloudflare sits in front of your storefront, match the hop count and origin
security to your hosting layout so all visitors do not collapse onto a single
Cloudflare edge IP bucket:

1. **Cloudflare → Vercel (web) + Render / Heroku (API)**:
   - Set `TRUSTED_PROXY_HOPS=2` on Vercel so `readClientIp` skips Vercel's outer
     proxy hop and selects the visitor IP appended by Cloudflare.
   - Set the same `PROXY_SHARED_SECRET` on both Vercel and Render/Heroku.
     Next.js proxy handlers (`/api/auth/*`, `/api/cart`, `/api/cart/*`,
     `/api/checkout`, `/api/checkout/*`, `/api/orders`, `/api/orders/*`, and
     `/api/contact`) stamp the resolved visitor IP in `x-proxy-client-ip`
     alongside `x-proxy-secret`, so intermediate hops between Vercel and
     Render/Heroku do not distort rate limit keys.
   - On Render, set `TRUST_PROXY=1` when the API host is reached directly behind
     Render's router (DNS-only in Cloudflare, or server-to-server from Vercel).
     Use `TRUST_PROXY=2` only when browsers really do call the API subdomain
     through Cloudflare's orange-cloud proxy **and** the `onrender.com` hostname
     is disabled, which Render allows, so direct requests cannot reach it.
   - On Heroku the `herokuapp.com` hostname always answers, so a direct request
     cannot be locked out at the platform. Keep `TRUST_PROXY=1` there unless a
     proxy in front rejects requests whose `Host` is the platform hostname. At
     two hops a caller who reaches the host directly can prepend its own address
     to `X-Forwarded-For` and claim a fresh contact rate limit bucket.
2. **Cloudflare → VPS with Docker Compose (Caddy or Nginx)**:
   - **Origin firewall (required):** restrict VPS ports `80` and `443` to
     Cloudflare's published IP ranges (or use Cloudflare Tunnel / Authenticated
     Origin Pulls) so callers cannot bypass Cloudflare and forge
     `X-Forwarded-For` or `CF-Connecting-IP` directly against Caddy or Nginx.
   - **Nginx: normalize at the edge, one hop**: `set_real_ip_from
<cloudflare-cidrs>;` plus `real_ip_header CF-Connecting-IP;` rewrites
     `$remote_addr`, so Nginx appends the real visitor address and the apps keep
     `TRUST_PROXY=1` and `TRUSTED_PROXY_HOPS=1`. See `deploy/nginx.conf.example`.
   - **Caddy: keep the CDN header, two hops**: add `trusted_proxies static
<cloudflare-cidrs>` to the `servers` block of Caddy's global options, so
     Caddy keeps Cloudflare's inbound `X-Forwarded-For` and appends its own peer
     (the edge address), then set `TRUST_PROXY=2` and `TRUSTED_PROXY_HOPS=2` to
     read the visitor two hops back. Caddy's `client_ip_headers` is not a
     substitute: it changes the address Caddy logs, matches on and forwards as
     PROXY protocol info, not the `X-Forwarded-For` Caddy sends upstream. See the
     comments in `deploy/Caddyfile`.
   - **Either proxy with no CDN in front**: Caddy or Nginx is the only appending
     hop, so keep `TRUST_PROXY=1` and `TRUSTED_PROXY_HOPS=1`.
3. **Cloudflare Tunnel (`cloudflared`) directly to containers**:
   - Without Caddy or Nginx in front of the containers, Cloudflare is the sole
     hop, so keep `TRUST_PROXY=1` and `TRUSTED_PROXY_HOPS=1`.

### Bare-metal Node.js

```bash
npm ci
npm run build
DATABASE_URL=postgresql://... npm run db:deploy --workspace=@crochet-peakz/api
npm run start:api   # or run both under systemd/PM2
npm run start:web
```

`npm run start:web` runs `next start` from a full checkout. If you deploy only
the standalone artifact, copy `apps/web/.next/static` and `apps/web/public` into
`apps/web/.next/standalone/apps/web/` (as the Dockerfile does), then run
`node apps/web/.next/standalone/apps/web/server.js`.

Run the web and API as separate processes behind Nginx, Caddy, or another
reverse proxy. The proxy should send `/api/auth/*`, `/api/cart`, `/api/cart/*`,
`/api/checkout`, `/api/checkout/*`, `/api/orders`, and `/api/orders/*` (16 KB
body cap) to port 3000,
`/api/webhooks/*` (1 MB, raw body untouched) and other `/api/*` requests to port
4000, and everything else to port 3000.

## Environment variables

### Runtime

| Variable         | Required | Default                 | Purpose                                                                                      |
| ---------------- | -------- | ----------------------- | -------------------------------------------------------------------------------------------- |
| `DATABASE_URL`   | yes      | —                       | PostgreSQL connection string used by Prisma                                                  |
| `PORT`           | no       | `4000` (API), `3000`    | HTTP listen port                                                                             |
| `HOST`           | no       | `0.0.0.0`               | Interface to bind                                                                            |
| `NODE_ENV`       | no       | `development`           | `development`, `test`, or `production`                                                       |
| `CORS_ORIGIN`    | no       | `http://localhost:3000` | Comma separated allowed origins; no `*`                                                      |
| `TRUST_PROXY`    | no       | `false`                 | Express `trust proxy` and hop depth (`1` behind one proxy, `2` behind CDN + appending proxy) |
| `RUN_MIGRATIONS` | no       | `false`                 | Docker entrypoint runs `prisma migrate deploy`                                               |

### Customer auth (API, required)

These are validated at startup; the API refuses to start when one is missing,
shorter than its minimum, or still looks like a sample value.

| Variable               | Purpose                                                                  |
| ---------------------- | ------------------------------------------------------------------------ |
| `JWT_SECRET`           | HS256 access token and OAuth state secret, at least 32 characters        |
| `JWT_REFRESH_SECRET`   | Refresh token hash key, at least 32 characters, different from the above |
| `PROXY_SHARED_SECRET`  | Shared secret the web proxy must send on every auth request, 16+ chars   |
| `WEB_APP_URL`          | Public web origin used in email links, OAuth callbacks, and redirects    |
| `GOOGLE_CLIENT_ID`     | Google OAuth 2.0 client id                                               |
| `GOOGLE_CLIENT_SECRET` | Google OAuth 2.0 client secret                                           |
| `FACEBOOK_APP_ID`      | Facebook app id                                                          |
| `FACEBOOK_APP_SECRET`  | Facebook app secret                                                      |
| `RESEND_API_KEY`       | Resend API key for verification and reset mail                           |
| `EMAIL_FROM`           | Verified sender, for example `Crochet PeakZ <hello@example.com>`         |

Register these redirect URIs in each provider's app settings. They point at the
web origin, which proxies the callback to the API:

- Google: `<WEB_APP_URL>/api/auth/google/callback`
- Facebook: `<WEB_APP_URL>/api/auth/facebook/callback`

Locally that is `http://localhost:3000/api/auth/google/callback` and
`http://localhost:3000/api/auth/facebook/callback`. Use the public web origin
in every deployed environment, not the API host.

#### Test-only OAuth endpoint overrides

These are unset in production and rejected when `NODE_ENV=production`. They
point the provider redirect, token exchange, and profile call at a local mock
so automated tests never load a live Google or Facebook login page.

| Variable                                                          | Purpose                                    |
| ----------------------------------------------------------------- | ------------------------------------------ |
| `GOOGLE_AUTH_URL`, `GOOGLE_TOKEN_URL`, `GOOGLE_USERINFO_URL`      | Google authorization, token, and profile   |
| `FACEBOOK_AUTH_URL`, `FACEBOOK_TOKEN_URL`, `FACEBOOK_PROFILE_URL` | Facebook authorization, token, and profile |

`apps/api/src/presentation/auth/oauth.integration.test.ts` starts the mock from
`apps/api/src/test-support/mock-oauth-provider.ts` and drives the entire round
trip through the real auth router and PostgreSQL. To run the same flow manually
through the web app, start the mock provider and copy the six values it prints:

```bash
npm run dev:mock-oauth --workspace=@crochet-peakz/api
```

Set `MOCK_GOOGLE_EMAIL` or `MOCK_FACEBOOK_EMAIL` to change the fixture account
the mock returns.

Other feature secrets (payment gateways, monitoring) are documented in
`apps/api/.env.example`.

### Catalog (API, required)

| Variable             | Purpose                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `R2_PUBLIC_BASE_URL` | Cloudflare R2 public base URL (custom domain or `https://pub-<id>.r2.dev`) used to build image URLs |

The API validates this at startup and rejects missing, placeholder, or malformed
values; it must be an absolute `https` URL without credentials, a query string,
or a hash. The public base URL is public information. The R2 S3 API endpoint
(`R2_ENDPOINT`, e.g. `https://<account-id>.r2.cloudflarestorage.com`), its
credentials (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`), and
`R2_BUCKET_NAME` are only needed when an upload feature lands. When product
images use a custom domain, pass the same `R2_PUBLIC_BASE_URL` when building the
web image so `next/image` allows that host.

### Contact form (API, optional)

| Variable                  | Purpose                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `CONTACT_EMAIL`           | Destination inbox for contact form messages (defaults to `hello@crochetpeakz.tech`)                  |
| `CONTACT_EMAIL_TRANSPORT` | Test-only override (`log`) used by Playwright E2E to log mail without Resend; rejected in production |

`CONTACT_EMAIL` controls the internal delivery destination inbox (useful when Resend is in test mode and only delivers to an authorized address), while the storefront pages always display `hello@crochetpeakz.tech` (`DEFAULT_CONTACT_EMAIL`) as the public contact address. `CONTACT_EMAIL_TRANSPORT=log` is rejected when `NODE_ENV=production` and is set automatically by `playwright.config.ts` and CI.

### Build time (web)

| Variable              | Purpose                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_URL` | Browser-facing API base URL, e.g. `/api` or `https://api.../api`                                   |
| `R2_PUBLIC_BASE_URL`  | Optional: custom R2 image domain to allow in `next/image` remote patterns; rebuild when it changes |

`NEXT_PUBLIC_*` values are baked into the client bundle. Changing one requires a
new web build; it is not a runtime setting.

### Auth proxy (web runtime)

Read by the Next.js server on each auth request, never sent to the browser.

| Variable              | Purpose                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `API_INTERNAL_URL`    | API base URL including `/api`, reached from the web server for auth and catalog reads                          |
| `PROXY_SHARED_SECRET` | Must equal the API value; authenticates auth calls and `x-proxy-client-ip` forwarded to the API                |
| `WEB_APP_URL`         | Public origin of this web app, used for auth redirects, canonical URLs, and metadata                           |
| `TRUSTED_PROXY_HOPS`  | Optional integer hop depth in `X-Forwarded-For` (default `1`; set `2` behind Cloudflare + Vercel/origin proxy) |

`NEXT_PUBLIC_API_URL` is only for browser calls to non-auth, non-cart,
non-checkout, non-order endpoints. The auth, shopping cart, checkout, and order
tracking flows always talk to the web origin (`/api/auth/*`, `/api/cart*`,
`/api/checkout*`, and `/api/orders*`), and the web server forwards them to
`API_INTERNAL_URL` with the shared secret.

### Stripe checkout and payments (API and web)

| Variable                             | Service     | Required in production | Purpose                                                                                                                                     |
| ------------------------------------ | ----------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`                  | API         | yes                    | Stripe secret key (`sk_test_...` or `sk_live_...`); blank/placeholder disables Pay outside prod                                             |
| `STRIPE_WEBHOOK_SECRET`              | API         | yes                    | Stripe webhook signing secret (`whsec_...`) used to verify `/api/webhooks/stripe`                                                           |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Web         | yes                    | Stripe publishable key (`pk_test_...` or `pk_live_...`); read at runtime (never breaks `next build`)                                        |
| `STRIPE_TRANSPORT`                   | API and web | no (rejected in prod)  | Test-only override (`fake`) for automated Playwright runs; rejected when `NODE_ENV=production` (API) or `WEB_APP_URL` uses `https://` (web) |

#### Stripe Dashboard setup

1. Create a webhook endpoint pointing directly at `https://<api-origin>/api/webhooks/stripe` (or `https://<storefront-origin>/api/webhooks/stripe` behind Caddy/Nginx, which routes `/api/webhooks/*` straight to Express with the raw body untouched).
2. Subscribe the endpoint to these events:
   - `payment_intent.succeeded`
   - `payment_intent.payment_failed`
   - `payment_intent.canceled`
   - `charge.refund.updated`
   - `refund.updated`
   - `refund.failed`
3. Copy the signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
4. Pin your Stripe account API version to match the installed SDK (`2026-11-18.endive`).
5. For Apple Pay and Google Pay, enable both wallets in **Stripe Dashboard → Settings → Payment methods** and register your storefront domain for Apple Pay domain verification (serve the verification file at `/.well-known/apple-developer-merchantid-domain-association`).

#### Manual local verification with Stripe CLI

```bash
# Forward signed Stripe test webhooks to the local API
stripe listen --forward-to http://localhost:4000/api/webhooks/stripe
```

Copy the printed `whsec_...` signing secret into `apps/api/.env` (`STRIPE_WEBHOOK_SECRET`), set `STRIPE_SECRET_KEY=sk_test_...` in `apps/api/.env` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...` in `apps/web/.env.local`, start `npm run dev`, and check out on `/checkout` with Stripe test cards (`4242...` for success, `4000...0002` for decline).

## Health checks

| Endpoint                | Meaning                                      |
| ----------------------- | -------------------------------------------- |
| `GET /api/health`       | API process is alive (used by Docker/Heroku) |
| `GET /api/health/ready` | API can reach PostgreSQL (503 until it can)  |
| `GET /health`           | Next.js web server is alive                  |

Use `/api/health` for liveness and `/api/health/ready` for readiness when your
orchestrator supports both.

## Database and migrations

- Any PostgreSQL 18 server works: Compose, a VPS, Supabase, Neon, RDS, or
  Heroku Postgres.
- `DATABASE_URL` is the only database variable. Prisma migrations and the
  runtime read it. If a provider offers a pooled URL and a direct URL, use the
  direct/session URL because the API is a long-lived process.
- Prisma 7 reads the CLI datasource URL, schema path, migration path, and seed
  command from `apps/api/prisma.config.ts`.
- Prisma Client is generated with the `prisma-client` provider into
  `apps/api/src/generated/prisma` (gitignored). `dev`, `build`, `typecheck`,
  `lint`, and `db:seed` generate it automatically; run
  `npm run db:generate --workspace=@crochet-peakz/api` after changing the schema.
- At runtime the API connects through `@prisma/adapter-pg` (the `pg` driver).
  Connection and idle timeouts are tuned to the Prisma 6 defaults. TLS follows
  the `sslmode`/`sslcert` parameters in `DATABASE_URL`; when a provider uses a
  private CA, set `NODE_EXTRA_CA_CERTS` instead of disabling validation.
- The API image copies `prisma.config.ts`, so `RUN_MIGRATIONS=true` applies
  migrations against the same `DATABASE_URL` the server uses.
- Dev migrations: `npm run db:migrate --workspace=@crochet-peakz/api`
- Production migrations: `npm run db:deploy --workspace=@crochet-peakz/api`
- Seed data is for local development only. Start the Compose database and run
  `npm run db:seed --workspace=@crochet-peakz/api` from a checkout with dev
  dependencies installed.

Always take a database backup before a production migration.

## Reverse proxy and cookies

When TLS terminates at a proxy, set `TRUST_PROXY=1` (or `2` behind Cloudflare
plus an appending origin proxy) so Express reads `X-Forwarded-Proto` and the
right `X-Forwarded-For` hop, and set `TRUSTED_PROXY_HOPS` to match on the web
server. Otherwise secure-cookie and rate limit decisions can be wrong.

For future authentication:

- Same origin (recommended): cookies are first-party, `SameSite=Lax` works.
- Separate origins: cookies need `SameSite=None; Secure`, and both origins need
  HTTPS. The API's `CORS_ORIGIN` must list the exact web origin.

## Troubleshooting

| Symptom                                   | Likely cause                                                                                    |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| API container exits immediately           | `DATABASE_URL` missing or migrations failed                                                     |
| `/api/health` works, `/ready` returns 503 | Database not reachable; check `DATABASE_URL` and network access                                 |
| Browser calls the wrong API host          | `NEXT_PUBLIC_API_URL` was changed without rebuilding the web image                              |
| CORS error                                | Origin missing from `CORS_ORIGIN`, or a wildcard was configured                                 |
| Cookies not set behind a proxy            | `TRUST_PROXY` not set, or proxy does not send `X-Forwarded-Proto`                               |
| `npm start` runs old code                 | Rebuild first: `npm run build`; API output is `apps/api/dist/index.js`                          |
| Prisma engine error on a non-Docker host  | Install OpenSSL and run `npm run db:generate --workspace=@crochet-peakz/api` on that host       |
| `Cannot find module .../generated/prisma` | Run `npm run db:generate --workspace=@crochet-peakz/api`; the folder is gitignored              |
| Prisma TLS/certificate error after v7     | `pg` validates certificates; add `sslmode`/`sslcert` to `DATABASE_URL` or `NODE_EXTRA_CA_CERTS` |
