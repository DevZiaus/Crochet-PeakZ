# apps/api payments

## Overview

Stripe payment integration for checkout. `src/infrastructure/payments/` implements the `PaymentGateway` port declared in `src/application/checkout/ports.ts`, runs the in process order expiry sweep, provides the disabled adapter, and logs checkout events. The Stripe SDK stays inside the adapter (and the test fake); application code works with normalized snapshots only.

## Key files

| File                                                     | Owns                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/infrastructure/payments/stripe-gateway.ts`          | `StripePaymentGateway`: pinned API version, PaymentIntents, refunds, and raw body webhook checks        |
| `src/infrastructure/payments/disabled-gateway.ts`        | `DisabledPaymentGateway`: fails closed when payments are not configured                                 |
| `src/infrastructure/payments/expiry-sweep.ts`            | `startOrderExpirySweep`: 60 second sweep calling `expireStaleOrdersBatch`                               |
| `src/infrastructure/payments/console-checkout-logger.ts` | Structured single line JSON checkout events without PII or secrets                                      |
| `src/application/checkout/ports.ts`                      | `PaymentGateway` port plus normalized `PaymentIntentSnapshot`, `RefundSnapshot`, `VerifiedWebhookEvent` |
| `src/test-support/fake-stripe-gateway.ts`                | Configurable in process gateway for API tests and end to end runs                                       |
| `src/infrastructure/payments/stripe-gateway.test.ts`     | HTTP stubbed adapter tests for requests, error mapping, and webhook verification                        |
| `src/infrastructure/payments/expiry-sweep.test.ts`       | Sweep interval, overlap, failure logging, and stop drain tests                                          |

## Conventions

- **Pinned API version**: `PINNED_STRIPE_API_VERSION` (`2026-11-18.endive`) matches the installed `stripe` SDK. Bump it together with the package and recheck the snapshot mapping.
- **Request budget**: every Stripe call uses `STRIPE_REQUEST_TIMEOUT_MS` (4 seconds) and `maxNetworkRetries` defaults to 0 so one call fits the shutdown budget. The expiry sweep and Stripe webhook retries provide the retry behavior.
- **Port boundary**: `PaymentGateway` methods accept and return plain snapshots. Refund statuses outside the known set map to `pending`; currency is lowercased for Stripe requests and uppercased in snapshots.
- **Idempotency**: PaymentIntent creation and refunds send caller supplied idempotency keys. The adapter never invents or changes them.
- **Error mapping**: Stripe `amount_too_small` becomes `PaymentAmountTooSmallError`; all other Stripe API failures become `PaymentProviderError`. Webhook verification failures become `WebhookSignatureError` without exposing the secret.
- **Webhook normalization**: `verifyWebhookEvent` checks the raw body against the `stripe-signature` header and returns the event id, type, `createdAt` from Stripe seconds, and a PaymentIntent or Refund snapshot only for handled event types.
- **Webhook dedupe**: a processed event answers 200 without changes. A duplicate that arrives while the first claim is still inside `WEBHOOK_CLAIM_IN_FLIGHT_GRACE_MS` throws `WebhookInProgressError` so the route answers 500 and Stripe retries after the grace window; a stale unprocessed claim is reclaimed as `RETRY_UNPROCESSED`.
- **Payment mode**: `resolveApiPaymentMode` in `src/config/env.ts` returns `fake` for `STRIPE_TRANSPORT=fake`, `stripe` when both Stripe secrets are real, and `disabled` otherwise.
- **Expiry sweep**: `startOrderExpirySweep` ticks every `EXPIRY_SWEEP_INTERVAL_MS` (60 seconds), skips a tick while the previous one runs, unrefs its timer, and `stop()` waits for the active tick. Tick failures log `checkout.expiry_sweep_tick_failed` and retry on the next tick.

## Gotchas

- During graceful shutdown, `CancelPaymentIntentOptions.shouldStop` skips the follow up retrieve after `payment_intent_unexpected_state` so the sweep stops inside its budget; the next sweep reconciles.
- Stripe calls never run inside a database transaction. Checkout logs carry event names and ids only, never client secrets or customer PII.
- `STRIPE_TRANSPORT=fake` is rejected in production; the fake event route `POST /api/test-support/stripe/events` mounts only when the mode is `fake`.
- `DisabledPaymentGateway` rejects every call with `PaymentProviderError` and its `verifyWebhookEvent` throws `WebhookSignatureError`.

## Related specs

- [0009 Checkout and Stripe payment](../../../../../docs/specs/0009-checkout-stripe-payment/index.md)
- [0004 Platform-agnostic deployment](../../../../../docs/specs/0004-platform-agnostic-deployment/index.md)

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._
