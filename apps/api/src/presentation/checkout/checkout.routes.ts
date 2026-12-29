import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import {
  checkoutQuerySchema,
  createCheckoutOrderSchema,
  orderNumberParamSchema,
} from "@crochet-peakz/shared";
import type { ZodError } from "zod";
import { createCheckoutOrder } from "../../application/checkout/create-checkout-order.js";
import { CheckoutApplicationError } from "../../application/checkout/errors.js";
import {
  getCheckout,
  type CheckoutUseCaseDependencies,
} from "../../application/checkout/get-checkout.js";
import { getCheckoutOrderStatus } from "../../application/checkout/get-checkout-order-status.js";
import type { TokenService } from "../../domain/ports/token-service.js";
import { createRequireAuth } from "../auth/auth-middleware.js";
import { createProxyGuard } from "../auth/proxy-guard.js";
import { createRateLimit } from "../auth/rate-limit.js";
import { AppError } from "../middleware/errorHandler.js";

/** Per IP guard across all checkout routes (120 requests per minute). */
export const CHECKOUT_IP_RATE_LIMIT = {
  windowMs: 60_000,
  max: 120,
} as const;

/** Per user rate limit for `GET /api/checkout` (60 requests per minute). */
export const CHECKOUT_QUOTE_RATE_LIMIT = {
  windowMs: 60_000,
  max: 60,
} as const;

/** Per user rate limit for `POST /api/checkout/orders` (10 requests per minute). */
export const CHECKOUT_CREATE_ORDER_RATE_LIMIT = {
  windowMs: 60_000,
  max: 10,
} as const;

/** Per user rate limit for `GET /api/checkout/orders/:orderNumber` (120 requests per minute). */
export const CHECKOUT_STATUS_RATE_LIMIT = {
  windowMs: 60_000,
  max: 120,
} as const;

/** Configuration for {@link createCheckoutRouter}. */
export interface CheckoutRouterOptions {
  checkout: CheckoutUseCaseDependencies;
  tokens: TokenService;
  proxySharedSecret: string;
  webAppUrl: string;
  trustedProxyHops: number;
  rateLimitNow?: () => number;
}

function toInvalidCheckoutError(error: ZodError): AppError {
  return new AppError(400, "Invalid checkout request.", {
    code: "INVALID_CHECKOUT",
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    },
  });
}

function requireAuthUserId(req: Request): string {
  const userId = req.auth?.userId;
  if (!userId) {
    throw new AppError(401, "Sign in to continue.");
  }
  return userId;
}

function asyncCheckoutHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch((error: unknown) => {
      if (error instanceof CheckoutApplicationError) {
        next(
          new AppError(error.statusCode, error.message, {
            code: error.code,
            ...(error.details !== undefined ? { details: error.details } : {}),
          }),
        );
        return;
      }
      next(error);
    });
  };
}

/**
 * Builds the Express router mounted at `/api/checkout`.
 * Every route requires `x-proxy-secret`, a valid customer/admin session,
 * per IP (120/min) and per user rate limits, and `WEB_APP_URL` origin on writes.
 */
export function createCheckoutRouter(options: CheckoutRouterOptions): Router {
  const router = Router();
  const clientIpConfig = {
    trustedHops: options.trustedProxyHops,
    proxySharedSecret: options.proxySharedSecret,
  };

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.use(
    createProxyGuard({
      sharedSecret: options.proxySharedSecret,
      webAppUrl: options.webAppUrl,
    }),
  );

  router.use(
    createRateLimit({
      ...CHECKOUT_IP_RATE_LIMIT,
      clientIp: clientIpConfig,
      ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
    }),
  );

  const requireAuth = createRequireAuth(options.tokens);

  const userKey = (req: Request): string =>
    `user:${req.auth?.userId ?? "anon"}`;

  const quoteLimiter = createRateLimit({
    ...CHECKOUT_QUOTE_RATE_LIMIT,
    key: userKey,
    clientIp: clientIpConfig,
    ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
  });

  const createOrderLimiter = createRateLimit({
    ...CHECKOUT_CREATE_ORDER_RATE_LIMIT,
    key: userKey,
    clientIp: clientIpConfig,
    ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
  });

  const statusLimiter = createRateLimit({
    ...CHECKOUT_STATUS_RATE_LIMIT,
    key: userKey,
    clientIp: clientIpConfig,
    ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
  });

  router.get(
    "/",
    requireAuth,
    quoteLimiter,
    asyncCheckoutHandler(async (req, res) => {
      const parsed = checkoutQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw toInvalidCheckoutError(parsed.error);
      }

      const data = await getCheckout(
        options.checkout,
        requireAuthUserId(req),
        parsed.data,
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ data });
    }),
  );

  router.post(
    "/orders",
    requireAuth,
    createOrderLimiter,
    asyncCheckoutHandler(async (req, res) => {
      const parsed = createCheckoutOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw toInvalidCheckoutError(parsed.error);
      }

      const data = await createCheckoutOrder(
        options.checkout,
        requireAuthUserId(req),
        parsed.data,
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ data });
    }),
  );

  router.get(
    "/orders/:orderNumber",
    requireAuth,
    statusLimiter,
    asyncCheckoutHandler(async (req, res) => {
      const parsed = orderNumberParamSchema.safeParse(req.params);
      if (!parsed.success) {
        throw toInvalidCheckoutError(parsed.error);
      }

      const data = await getCheckoutOrderStatus(
        options.checkout,
        requireAuthUserId(req),
        parsed.data.orderNumber,
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ data });
    }),
  );

  return router;
}
