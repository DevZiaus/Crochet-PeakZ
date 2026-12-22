import express, { Router } from "express";
import type { ConfirmPaymentDependencies } from "../../application/checkout/confirm-payment.js";
import {
  WebhookInProgressError,
  WebhookSignatureError,
} from "../../application/checkout/errors.js";
import { handleStripeWebhook } from "../../application/checkout/handle-stripe-webhook.js";
import { AppError } from "../middleware/errorHandler.js";

/**
 * Builds the Express router for `POST /api/webhooks/stripe`.
 *
 * Must be mounted BEFORE `express.json()` so `express.raw` preserves the exact
 * byte payload required by `stripe.webhooks.constructEvent`. Exempt from proxy
 * guard and origin checks by design; authenticated strictly via signature.
 */
export function createStripeWebhookRouter(
  deps: ConfirmPaymentDependencies,
): Router {
  const router = Router();

  router.post(
    "/stripe",
    express.raw({ type: "application/json", limit: "1mb" }),
    (req, res, next) => {
      const signature = req.header("stripe-signature");
      const rawBody = Buffer.isBuffer(req.body) ? req.body : null;

      if (!signature || !rawBody) {
        deps.logger.warn("checkout.webhook_signature_missing", {
          hasSignature: Boolean(signature),
          hasRawBody: Boolean(rawBody),
        });
        next(
          new AppError(400, "Missing or invalid Stripe webhook signature.", {
            code: "INVALID_WEBHOOK_SIGNATURE",
          }),
        );
        return;
      }

      handleStripeWebhook(deps, rawBody, signature)
        .then((result) => {
          res.status(200).json(result);
        })
        .catch((error: unknown) => {
          if (error instanceof WebhookSignatureError) {
            deps.logger.warn("checkout.webhook_signature_invalid", {
              reason: error.message,
            });
            next(
              new AppError(400, error.message, {
                code: "INVALID_WEBHOOK_SIGNATURE",
              }),
            );
            return;
          }
          if (error instanceof WebhookInProgressError) {
            next(
              new AppError(500, error.message, {
                code: "WEBHOOK_IN_PROGRESS",
              }),
            );
            return;
          }
          next(error);
        });
    },
  );

  return router;
}
