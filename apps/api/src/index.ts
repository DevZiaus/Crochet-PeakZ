import dotenv from "dotenv";
import type { Router } from "express";
import type { Server } from "node:http";
import { createApp, type CheckoutRouters } from "./app.js";
import {
  getContactEmailStartupWarning,
  getTrustedProxyHops,
  loadEnv,
} from "./config/env.js";
import {
  createDatabase,
  type Database,
} from "./infrastructure/database/prisma.js";
import { PrismaUserRepository } from "./infrastructure/database/user.repository.js";
import { PrismaSessionRepository } from "./infrastructure/database/session.repository.js";
import { BcryptPasswordHasher } from "./infrastructure/auth/bcrypt-password-hasher.js";
import { JwtTokenService } from "./infrastructure/auth/jwt-token-service.js";
import { ResendEmailSender } from "./infrastructure/email/resend-email-sender.js";
import { ResendContactEmailSender } from "./infrastructure/email/resend-contact-email-sender.js";
import { createOAuthAuthenticator } from "./infrastructure/oauth/passport.js";
import { systemClock } from "./domain/ports/clock.js";
import type { AuthDependencies } from "./application/dependencies.js";
import type { CatalogDependencies } from "./application/catalog/dependencies.js";
import type { ContactDependencies } from "./application/contact/dependencies.js";
import { createAuthRouter } from "./presentation/auth/auth.routes.js";
import { createCartRouter } from "./presentation/cart/cart.routes.js";
import { createCatalogRouter } from "./presentation/catalog/catalog.routes.js";
import { createContactRouter } from "./presentation/contact/contact.routes.js";
import { createCheckoutRouter } from "./presentation/checkout/checkout.routes.js";
import { createOrdersRouter } from "./presentation/orders/orders.routes.js";
import { createStripeWebhookRouter } from "./presentation/checkout/stripe-webhook.routes.js";
import { createStripeTestSupportRouter } from "./presentation/checkout/test-support.routes.js";
import { PrismaCartRepository } from "./infrastructure/database/cart.repository.js";
import { PrismaCatalogRepository } from "./infrastructure/database/catalog.repository.js";
import { PrismaCheckoutRepository } from "./infrastructure/database/checkout.repository.js";
import { R2ImageUrlResolver } from "./infrastructure/r2/image-url-resolver.js";
import { StripePaymentGateway } from "./infrastructure/payments/stripe-gateway.js";
import { DisabledPaymentGateway } from "./infrastructure/payments/disabled-gateway.js";
import { consoleCheckoutLogger } from "./infrastructure/payments/console-checkout-logger.js";
import {
  startOrderExpirySweep,
  type OrderExpirySweepHandle,
} from "./infrastructure/payments/expiry-sweep.js";
import { FakeStripeGateway } from "./test-support/fake-stripe-gateway.js";
import type { PaymentGateway } from "./application/checkout/ports.js";

dotenv.config({ quiet: true });

/**
 * Hard limit for graceful shutdown before forcing exit. The deployment runtime
 * contract allows a 10 second maximum, matching Docker's default stop timeout,
 * so force exit sits just inside it. The expiry sweep stops between Stripe
 * calls and each Stripe request is capped at 4 seconds with no SDK retries, so
 * a draining tick finishes well within this budget.
 */
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 9_000;

/**
 * Registers SIGTERM/SIGINT handlers so containers and process managers can
 * stop the API without dropping in-flight requests, active expiry ticks, or
 * leaking DB connections.
 *
 * @param server HTTP server returned by `app.listen`.
 * @param database Database handle to close.
 * @param expirySweep Optional order expiry sweep handle to drain before DB disconnect.
 */
function installShutdownHandlers(
  server: Server,
  database: Database,
  expirySweep?: OrderExpirySweepHandle,
): void {
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    console.log(`[API] ${signal} received, shutting down gracefully`);
    const sweepStopped = expirySweep?.stop() ?? Promise.resolve();

    // The runtime contract allows a 10 second maximum, matching Docker's default
    // stop timeout. Stopping between Stripe calls keeps a draining sweep inside
    // it.
    const forceExit = setTimeout(() => {
      console.error("[API] Graceful shutdown timed out, forcing exit");
      process.exit(1);
    }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });

    void Promise.allSettled([serverClosed, sweepStopped])
      .then(() => database.disconnect())
      .catch((error: unknown) => {
        console.error("[API] Error disconnecting database:", error);
      })
      .finally(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
  };

  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
}

/**
 * Starts the server: validates env, connects to the database, and listens.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const trustedProxyHops = getTrustedProxyHops(env.trustProxy);
  const contactEmailWarning = getContactEmailStartupWarning(env);
  if (
    contactEmailWarning &&
    env.nodeEnv !== "test" &&
    env.contactEmailTransport !== "log"
  ) {
    console.warn(contactEmailWarning);
  }
  const database = createDatabase(env.databaseUrl);

  try {
    // Verify database connection, but keep serving liveness checks if the
    // database is temporarily unavailable.
    await database.client.$connect();
    console.log("[DB] Connected to PostgreSQL");
  } catch (error) {
    console.warn(
      "[DB] Could not connect to PostgreSQL. The server will start, " +
        "but database features will not work until the connection is available.",
    );
    console.warn("[DB]", error instanceof Error ? error.message : error);
  }

  const authRouter = buildAuthRouter();
  const catalogRouter = buildCatalogRouter();
  const contactRouter = buildContactRouter();
  const cartRouter = buildCartRouter();
  const { checkoutRouters, expirySweep } = buildCheckoutStack();
  const app = createApp(
    env,
    database.checkHealth,
    authRouter,
    catalogRouter,
    contactRouter,
    cartRouter,
    checkoutRouters,
  );

  /**
   * Builds the checkout router, raw body Stripe webhook router, optional fake
   * test events router, and starts the 60 second unpaid order expiry sweep.
   */
  function buildCheckoutStack(): {
    checkoutRouters: CheckoutRouters;
    expirySweep: OrderExpirySweepHandle;
  } {
    const checkoutRepo = new PrismaCheckoutRepository(
      database.client,
      consoleCheckoutLogger,
    );
    const imageUrls = new R2ImageUrlResolver(env.r2PublicBaseUrl);
    const tokens = new JwtTokenService({
      jwtSecret: env.jwtSecret,
      refreshSecret: env.jwtRefreshSecret,
    });

    let gateway: PaymentGateway;
    let fakeGateway: FakeStripeGateway | null = null;
    if (env.stripe?.transport === "fake") {
      fakeGateway = new FakeStripeGateway(env.stripe.webhookSecret);
      gateway = fakeGateway;
    } else if (env.stripe?.secretKey && env.stripe.webhookSecret) {
      gateway = new StripePaymentGateway(
        env.stripe.secretKey,
        env.stripe.webhookSecret,
      );
    } else {
      gateway = new DisabledPaymentGateway();
    }

    const checkoutDeps = {
      checkout: checkoutRepo,
      gateway,
      imageUrls,
      clock: systemClock,
      logger: consoleCheckoutLogger,
    };

    const checkoutRouter = createCheckoutRouter({
      checkout: checkoutDeps,
      tokens,
      proxySharedSecret: env.proxySharedSecret,
      webAppUrl: env.webAppUrl,
      trustedProxyHops,
    });

    const ordersRouter = createOrdersRouter({
      checkout: checkoutDeps,
      tokens,
      proxySharedSecret: env.proxySharedSecret,
      webAppUrl: env.webAppUrl,
      trustedProxyHops,
    });

    const stripeWebhookRouter = createStripeWebhookRouter(checkoutDeps);

    const stripeTestSupportRouter = fakeGateway
      ? createStripeTestSupportRouter({
          deps: checkoutDeps,
          fakeGateway,
          tokens,
          proxySharedSecret: env.proxySharedSecret,
          webAppUrl: env.webAppUrl,
          trustedProxyHops,
        })
      : undefined;

    const sweep = startOrderExpirySweep(checkoutDeps);

    return {
      checkoutRouters: {
        checkoutRouter,
        ordersRouter,
        stripeWebhookRouter,
        stripeTestSupportRouter,
      },
      expirySweep: sweep,
    };
  }

  /**
   * Builds the shopping cart router.
   */
  function buildCartRouter(): Router {
    const imageUrls = new R2ImageUrlResolver(env.r2PublicBaseUrl);
    const tokens = new JwtTokenService({
      jwtSecret: env.jwtSecret,
      refreshSecret: env.jwtRefreshSecret,
    });

    return createCartRouter({
      quote: {
        catalog: new PrismaCatalogRepository(database.client),
        imageUrls,
        clock: systemClock,
      },
      account: {
        carts: new PrismaCartRepository(database.client),
        imageUrls,
        clock: systemClock,
      },
      tokens,
      proxySharedSecret: env.proxySharedSecret,
      webAppUrl: env.webAppUrl,
      trustedProxyHops,
    });
  }

  /**
   * Builds the contact form dependencies and Express router.
   */
  function buildContactRouter(): Router {
    const contact: ContactDependencies = {
      emails: new ResendContactEmailSender({
        apiKey: env.resendApiKey,
        from: env.emailFrom,
        to: env.contactEmail,
        transport:
          env.contactEmailTransport === "log"
            ? (email) => {
                console.info(
                  `[contact] (log transport) "${email.subject}" from ${email.from} to ${email.to.join(", ")} (reply-to ${email.replyTo})`,
                );
                return Promise.resolve({ error: null });
              }
            : undefined,
      }),
      clock: systemClock,
    };

    return createContactRouter({
      contact,
      allowedOrigins: [...new Set([env.webAppUrl, ...env.corsOrigins])],
      trustedProxyHops,
      proxySharedSecret: env.proxySharedSecret,
    });
  }

  /**
   * Builds the catalog dependencies from the validated environment and the
   * Prisma client.
   */
  function buildCatalogRouter(): Router {
    const catalog: CatalogDependencies = {
      catalog: new PrismaCatalogRepository(database.client),
      imageUrls: new R2ImageUrlResolver(env.r2PublicBaseUrl),
    };

    return createCatalogRouter(catalog);
  }

  /**
   * Builds the auth dependencies from the validated environment and the
   * Prisma client.
   */
  function buildAuthRouter(): Router {
    const auth: AuthDependencies = {
      users: new PrismaUserRepository(database.client),
      sessions: new PrismaSessionRepository(database.client),
      passwords: new BcryptPasswordHasher(),
      tokens: new JwtTokenService({
        jwtSecret: env.jwtSecret,
        refreshSecret: env.jwtRefreshSecret,
      }),
      emails: new ResendEmailSender({
        apiKey: env.resendApiKey,
        from: env.emailFrom,
        logLinks: env.nodeEnv !== "production",
      }),
      clock: systemClock,
      webAppUrl: env.webAppUrl,
    };

    return createAuthRouter({
      auth,
      proxySharedSecret: env.proxySharedSecret,
      webAppUrl: env.webAppUrl,
      isProduction: env.nodeEnv === "production",
      trustedProxyHops,
      authenticator: createOAuthAuthenticator({
        webAppUrl: env.webAppUrl,
        google: env.googleClient,
        facebook: env.facebookClient,
      }),
    });
  }
  const server = app.listen(env.port, env.host, () => {
    console.log(
      `[API] Crochet PeakZ API running on http://${env.host}:${env.port}`,
    );
    console.log(
      `[API] Health check: http://${env.host}:${env.port}/api/health`,
    );
  });

  server.on("error", (error) => {
    console.error("[FATAL] HTTP server error:", error);
    process.exit(1);
  });

  installShutdownHandlers(server, database, expirySweep);
}

main().catch((error: unknown) => {
  console.error("[FATAL] Failed to start server:", error);
  process.exit(1);
});
