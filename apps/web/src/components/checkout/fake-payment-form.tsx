"use client";

import { useState } from "react";
import { AlertCircle, CreditCard, Loader2, Lock } from "lucide-react";
import type {
  CheckoutOrderCreateResponseDto,
  CurrencyCode,
  FakeStripeEventOutcome,
} from "@crochet-peakz/shared";
import { Button } from "@/components/ui/button";
import { postFakeStripeEvent } from "@/lib/checkout/client";

/** Props for {@link FakePaymentForm}. */
export interface FakePaymentFormProps {
  currency: CurrencyCode;
  payLabel: string;
  disabled: boolean;
  onBeforeSubmit: () => boolean;
  onSubmissionStateChange: (submitting: boolean) => void;
  onCreateOrder: () => Promise<CheckoutOrderCreateResponseDto | null>;
  onConfirmedWithoutRedirect: (orderNumber: string) => void;
}

/**
 * Local test payment surface rendered ONLY when `STRIPE_TRANSPORT=fake`
 * (`paymentMode === "fake"`). Exercises real order creation, signed webhook
 * delivery, declines, retries, and confirmation without contacting live Stripe.
 */
export function FakePaymentForm({
  currency,
  payLabel,
  disabled,
  onBeforeSubmit,
  onSubmissionStateChange,
  onCreateOrder,
  onConfirmedWithoutRedirect,
}: FakePaymentFormProps) {
  const [outcome, setOutcome] = useState<FakeStripeEventOutcome>("succeeded");
  const [submitting, setSubmitting] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  const methodSummary = currency === "USD" ? "Card, Link" : "Card";

  async function handlePay(): Promise<void> {
    if (submitting || disabled) {
      return;
    }

    setPaymentError(null);
    if (!onBeforeSubmit()) {
      return;
    }

    setSubmitting(true);
    onSubmissionStateChange(true);
    try {
      const created = await onCreateOrder();
      if (!created) {
        return;
      }

      await postFakeStripeEvent(created.orderNumber, outcome);

      if (outcome === "failed") {
        setPaymentError("Your card was declined.");
        return;
      }

      onConfirmedWithoutRedirect(created.orderNumber);
    } catch (error) {
      setPaymentError(
        error instanceof Error
          ? error.message
          : "Your payment could not be completed. Try again.",
      );
    } finally {
      setSubmitting(false);
      onSubmissionStateChange(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-lg border border-border bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <CreditCard className="size-4 text-primary" aria-hidden="true" />
            <span>Test payment simulator</span>
          </div>
          <span className="text-xs text-muted-foreground">
            Methods: {methodSummary}
          </span>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-foreground">
            Simulated card outcome
          </legend>
          <div className="flex flex-col gap-2 sm:flex-row sm:gap-4">
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground">
              <input
                type="radio"
                name="fake-payment-outcome"
                value="succeeded"
                checked={outcome === "succeeded"}
                onChange={() => {
                  setOutcome("succeeded");
                }}
                className="size-4 accent-primary"
              />
              <span>Approve payment</span>
            </label>
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground">
              <input
                type="radio"
                name="fake-payment-outcome"
                value="failed"
                checked={outcome === "failed"}
                onChange={() => {
                  setOutcome("failed");
                }}
                className="size-4 accent-primary"
              />
              <span>Simulate card decline</span>
            </label>
          </div>
        </fieldset>
      </div>

      {paymentError ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-destructive bg-destructive/10 p-3.5 text-sm text-destructive"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{paymentError}</span>
        </div>
      ) : null}

      <Button
        type="button"
        disabled={disabled || submitting}
        aria-busy={submitting || undefined}
        onClick={() => {
          void handlePay();
        }}
        className="min-h-[44px] w-full text-base font-medium"
      >
        {submitting ? (
          <>
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            <span>Processing...</span>
          </>
        ) : (
          <>
            <Lock className="size-4" aria-hidden="true" />
            <span>{payLabel}</span>
          </>
        )}
      </Button>
    </div>
  );
}
