import {
  PaymentProviderError,
  WebhookSignatureError,
} from "../../application/checkout/errors.js";
import type {
  CancelPaymentIntentOptions,
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentSnapshot,
  RefundSnapshot,
  VerifiedWebhookEvent,
} from "../../application/checkout/ports.js";

/**
 * Fallback `PaymentGateway` adapter used outside production when Stripe keys
 * are blank or set to placeholders. Always reports `mode = "disabled"`.
 */
export class DisabledPaymentGateway implements PaymentGateway {
  readonly mode = "disabled" as const;

  createPaymentIntent(
    _input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentSnapshot> {
    return Promise.reject(new PaymentProviderError("Payments are not set up."));
  }

  retrievePaymentIntent(
    _providerReference: string,
  ): Promise<PaymentIntentSnapshot> {
    return Promise.reject(new PaymentProviderError("Payments are not set up."));
  }

  cancelPaymentIntent(
    _providerReference: string,
    _options?: CancelPaymentIntentOptions,
  ): Promise<PaymentIntentSnapshot> {
    return Promise.reject(new PaymentProviderError("Payments are not set up."));
  }

  refundPaymentIntent(
    _providerReference: string,
    _idempotencyKey: string,
    _metadata?: Record<string, string>,
  ): Promise<RefundSnapshot> {
    return Promise.reject(new PaymentProviderError("Payments are not set up."));
  }

  retrieveRefund(_refundId: string): Promise<RefundSnapshot> {
    return Promise.reject(new PaymentProviderError("Payments are not set up."));
  }

  verifyWebhookEvent(
    _rawBody: Buffer,
    _signatureHeader: string,
  ): VerifiedWebhookEvent {
    throw new WebhookSignatureError("Stripe webhook secret is not configured.");
  }
}
