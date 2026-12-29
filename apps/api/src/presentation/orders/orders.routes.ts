import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { CheckoutApplicationError } from "../../application/checkout/errors.js";
import type { CheckoutUseCaseDependencies } from "../../application/checkout/get-checkout.js";
import { getOrderDetail } from "../../application/orders/get-order-detail.js";
import { listRecentOrders } from "../../application/orders/list-recent-orders.js";
import type { TokenService } from "../../domain/ports/token-service.js";
import { createRequireAuth } from "../auth/auth-middleware.js";
import { createProxyGuard } from "../auth/proxy-guard.js";
import { createRateLimit } from "../auth/rate-limit.js";
import { AppError } from "../middleware/errorHandler.js";

/** Per IP and per user rate limit for the customer orders endpoints (60/min). */
export const ORDERS_RATE_LIMIT = {
  windowMs: 60_000,
  max: 60,
} as const;

/** Configuration for {@link createOrdersRouter}. */
export interface OrdersRouterOptions {
  checkout: CheckoutUseCaseDependencies;
  tokens: TokenService;
  proxySharedSecret: string;
  webAppUrl: string;
  trustedProxyHops: number;
  rateLimitNow?: () => number;
}

function requireAuthUserId(req: Request): string {
  const userId = req.auth?.userId;
  if (!userId) {
    throw new AppError(401, "Sign in to continue.");
  }
  return userId;
}

function requireAuthRole(req: Request): "CUSTOMER" | "ADMIN" {
  return req.auth?.role === "ADMIN" ? "ADMIN" : "CUSTOMER";
}

function asyncOrdersHandler(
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
 * Builds the Express router mounted at `/api/orders`.
 * Requires `x-proxy-secret`, a valid session, 60 requests per minute per IP
 * and per authenticated user, and sends `Cache-Control: no-store` on every
 * response including errors.
 */
export function createOrdersRouter(options: OrdersRouterOptions): Router {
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
      ...ORDERS_RATE_LIMIT,
      clientIp: clientIpConfig,
      ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
    }),
  );

  const requireAuth = createRequireAuth(options.tokens);
  const userKey = (req: Request): string =>
    `user:${req.auth?.userId ?? "anon"}`;

  const userLimiter = createRateLimit({
    ...ORDERS_RATE_LIMIT,
    key: userKey,
    clientIp: clientIpConfig,
    ...(options.rateLimitNow ? { now: options.rateLimitNow } : {}),
  });

  router.get(
    "/",
    requireAuth,
    userLimiter,
    asyncOrdersHandler(async (req, res) => {
      const data = await listRecentOrders(
        options.checkout,
        requireAuthUserId(req),
      );
      res.status(200).json(data);
    }),
  );

  router.get(
    "/:orderNumber",
    requireAuth,
    userLimiter,
    asyncOrdersHandler(async (req, res) => {
      const rawOrderNumber = req.params.orderNumber;
      const data = await getOrderDetail(
        options.checkout,
        {
          userId: requireAuthUserId(req),
          role: requireAuthRole(req),
        },
        typeof rawOrderNumber === "string" ? rawOrderNumber : "",
      );
      res.status(200).json({ data });
    }),
  );

  return router;
}
