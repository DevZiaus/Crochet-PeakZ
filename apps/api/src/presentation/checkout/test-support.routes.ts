import { Router } from "express";
import { fakeStripeEventBodySchema } from "@crochet-peakz/shared";
import type { ConfirmPaymentDependencies } from "../../application/checkout/confirm-payment.js";
import { handleStripeWebhook } from "../../application/checkout/handle-stripe-webhook.js";
import type { TokenService } from "../../domain/ports/token-service.js";
import type { FakeStripeGateway } from "../../test-support/fake-stripe-gateway.js";
import { createRequireAuth } from "../auth/auth-middleware.js";
import { createProxyGuard } from "../auth/proxy-guard.js";
import { AppError } from "../middleware/errorHandler.js";

/** Configuration for the test only fake Stripe event trigger router. */
export interface StripeTestSupportRouterOptions {
  deps: ConfirmPaymentDependencies;
  fakeGateway: FakeStripeGateway;
  tokens: TokenService;
  proxySharedSecret: string;
  webAppUrl: string;
}

/**
 * Mounted ONLY when `STRIPE_TRANSPORT=fake`. Signs a real Stripe webhook
 * payload using `Stripe.webhooks.generateTestHeaderString` and dispatches it
 * through `handleStripeWebhook` so Playwright runs exercise signature
 * verification, deduplication, and order confirmation end to end.
 */
export function createStripeTestSupportRouter(
  options: StripeTestSupportRouterOptions,
): Router {
  const router = Router();

  router.use(
    createProxyGuard({
      sharedSecret: options.proxySharedSecret,
      webAppUrl: options.webAppUrl,
    }),
  );

  router.post(
    "/events",
    createRequireAuth(options.tokens),
    (req, res, next) => {
      const parsed = fakeStripeEventBodySchema.safeParse(req.body);
      if (!parsed.success) {
        next(
          new AppError(400, "Invalid test event request.", {
            code: "INVALID_CHECKOUT",
          }),
        );
        return;
      }

      const userId = req.auth?.userId;
      if (!userId) {
        next(new AppError(401, "Sign in to continue."));
        return;
      }

      const { orderNumber, outcome } = parsed.data;

      (async () => {
        const order =
          await options.deps.checkout.findOrderByNumber(orderNumber);
        if (!order || order.userId !== userId) {
          throw new AppError(404, "Order not found.", {
            code: "ORDER_NOT_FOUND",
          });
        }

        const latestPayment = order.payments[order.payments.length - 1];
        if (!latestPayment) {
          throw new AppError(404, "Payment attempt not found.", {
            code: "ORDER_NOT_FOUND",
          });
        }

        const eventType =
          outcome === "succeeded"
            ? "payment_intent.succeeded"
            : "payment_intent.payment_failed";

        const signed = options.fakeGateway.buildSignedWebhookPayload({
          type: eventType,
          providerReference: latestPayment.providerReference,
          amount: Math.round(order.totalAmount * 100),
          currency: order.currency,
          metadata: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
          },
          ...(outcome === "failed"
            ? {
                failureCode: "card_declined",
                failureMessage: "Your card was declined.",
              }
            : {}),
        });

        const result = await handleStripeWebhook(
          options.deps,
          Buffer.from(signed.payload, "utf8"),
          signed.signature,
        );
        res.status(200).json({ ...result, eventId: signed.eventId });
      })().catch(next);
    },
  );

  return router;
}
