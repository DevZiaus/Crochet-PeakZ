import express, { type Router } from "express";
import cors from "cors";
import type { ApiEnv } from "./config/env.js";
import { createHealthRouter } from "./presentation/routes/health.routes.js";
import { errorHandler } from "./presentation/middleware/errorHandler.js";

/** Optional checkout and payment routers wired into Express. */
export interface CheckoutRouters {
  /** Session and proxy guarded `/api/checkout` router. */
  checkoutRouter?: Router | undefined;
  /** Raw body `/api/webhooks` router (mounted before `express.json`). */
  stripeWebhookRouter?: Router | undefined;
  /** Test only `/api/test-support/stripe` router (mounted only in fake transport). */
  stripeTestSupportRouter?: Router | undefined;
  /** Session and proxy guarded `/api/orders` router. */
  ordersRouter?: Router | undefined;
}

/**
 * Creates and configures the Express application.
 *
 * Kept separate from `index.ts` so integration tests can build the real app
 * without importing the process entry point, which starts listening.
 *
 * @param env Validated runtime configuration.
 * @param checkDatabase Readiness probe for PostgreSQL.
 * @param authRouter Auth router, wired with its repositories and ports.
 * @param catalogRouter Public catalog router.
 * @param contactRouter Public contact form router.
 * @param cartRouter Shopping cart router.
 * @param checkoutRouters Checkout, Stripe webhook, and optional test routers.
 * @returns Configured Express application.
 */
export function createApp(
  env: ApiEnv,
  checkDatabase: () => Promise<boolean>,
  authRouter?: Router,
  catalogRouter?: Router,
  contactRouter?: Router,
  cartRouter?: Router,
  checkoutRouters?: CheckoutRouters,
): express.Application {
  const app = express();

  app.disable("x-powered-by");

  if (env.trustProxy !== false) {
    app.set("trust proxy", env.trustProxy);
  }

  // Raw body Stripe webhooks MUST mount before `express.json()` consumes the stream.
  if (checkoutRouters?.stripeWebhookRouter) {
    app.use("/api/webhooks", checkoutRouters.stripeWebhookRouter);
  }

  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
    }),
  );
  app.use("/api/cart", express.json({ limit: "16kb" }));
  app.use("/api/checkout", express.json({ limit: "16kb" }));
  app.use("/api/orders", express.json({ limit: "16kb" }));
  app.use("/api/test-support/stripe", express.json({ limit: "16kb" }));
  app.use(express.json({ limit: "1mb" }));

  app.use("/api", createHealthRouter({ checkDatabase }));

  if (authRouter) {
    app.use("/api/auth", authRouter);
  }

  if (cartRouter) {
    app.use("/api/cart", cartRouter);
  }

  if (checkoutRouters?.checkoutRouter) {
    app.use("/api/checkout", checkoutRouters.checkoutRouter);
  }

  if (checkoutRouters?.ordersRouter) {
    app.use("/api/orders", checkoutRouters.ordersRouter);
  }

  if (checkoutRouters?.stripeTestSupportRouter) {
    app.use(
      "/api/test-support/stripe",
      checkoutRouters.stripeTestSupportRouter,
    );
  }

  if (catalogRouter) {
    app.use("/api", catalogRouter);
  }

  if (contactRouter) {
    app.use("/api", contactRouter);
  }

  // Error handler (must be last)
  app.use(errorHandler);

  return app;
}
