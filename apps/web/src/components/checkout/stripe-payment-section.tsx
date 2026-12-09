"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Stripe, StripeElementsOptionsMode } from "@stripe/stripe-js";
import { useTheme } from "next-themes";
import { AlertCircle, Loader2, Lock } from "lucide-react";
import type {
  CheckoutOrderCreateResponseDto,
  CurrencyCode,
} from "@crochet-peakz/shared";
import { Button } from "@/components/ui/button";
import { buildStripeAppearance } from "@/lib/checkout/appearance";

const stripePromiseCache = new Map<string, Promise<Stripe | null>>();

function getStripePromise(publishableKey: string): Promise<Stripe | null> {
  let promise = stripePromiseCache.get(publishableKey);
  if (!promise) {
    promise = loadStripe(publishableKey).then(
      (instance) => {
        if (
          instance === null &&
          stripePromiseCache.get(publishableKey) === promise
        ) {
          stripePromiseCache.delete(publishableKey);
        }
        return instance;
      },
      (error: unknown) => {
        if (stripePromiseCache.get(publishableKey) === promise) {
          stripePromiseCache.delete(publishableKey);
        }
        throw error;
      },
    );
    stripePromiseCache.set(publishableKey, promise);
  }
  return promise;
}

function clearStripePromise(publishableKey: string): void {
  stripePromiseCache.delete(publishableKey);
}

function buildInitialElementsOptions(
  amountMinor: number,
  currency: CurrencyCode,
  isDark: boolean,
): StripeElementsOptionsMode {
  return {
    mode: "payment",
    amount: amountMinor,
    currency: currency.toLowerCase(),
    allowedPaymentMethodTypes: currency === "USD" ? ["card", "link"] : ["card"],
    appearance: buildStripeAppearance(isDark),
  };
}

/** Props for {@link StripePaymentSection}. */
export interface StripePaymentSectionProps {
  publishableKey: string;
  amountMinor: number;
  currency: CurrencyCode;
  payLabel: string;
  disabled: boolean;
  onBeforeSubmit: () => boolean;
  onCreateOrder: () => Promise<CheckoutOrderCreateResponseDto | null>;
  onConfirmedWithoutRedirect: (orderNumber: string) => void;
}

interface InnerStripePaymentFormProps {
  amountMinor: number;
  currency: CurrencyCode;
  payLabel: string;
  disabled: boolean;
  isDark: boolean;
  onBeforeSubmit: () => boolean;
  onCreateOrder: () => Promise<CheckoutOrderCreateResponseDto | null>;
  onConfirmedWithoutRedirect: (orderNumber: string) => void;
  onLoadError: () => void;
}

function InnerStripePaymentForm({
  amountMinor,
  currency,
  payLabel,
  disabled,
  isDark,
  onBeforeSubmit,
  onCreateOrder,
  onConfirmedWithoutRedirect,
  onLoadError,
}: InnerStripePaymentFormProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [submitting, setSubmitting] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [syncedSignature, setSyncedSignature] = useState<string>("");
  const [updateFailedSignature, setUpdateFailedSignature] = useState<
    string | null
  >(null);
  const [updateRetryCount, setUpdateRetryCount] = useState(0);
  const lastSyncedRef = useRef<string>("");

  const signature = `${String(amountMinor)}:${currency}:${String(isDark)}`;
  const updateFailed = updateFailedSignature === signature;
  const elementsSynced = elements !== null && syncedSignature === signature;
  const payDisabled =
    disabled || submitting || !stripe || !elementsSynced || updateFailed;

  useEffect(() => {
    if (!elements) {
      return;
    }
    if (lastSyncedRef.current === signature) {
      return;
    }
    let cancelled = false;
    const allowedPaymentMethodTypes =
      currency === "USD" ? ["card", "link"] : ["card"];

    elements
      .update({
        amount: amountMinor,
        currency: currency.toLowerCase(),
        allowedPaymentMethodTypes,
        appearance: buildStripeAppearance(isDark),
      })
      .then(
        () => {
          if (!cancelled) {
            lastSyncedRef.current = signature;
            setSyncedSignature(signature);
            setUpdateFailedSignature(null);
          }
        },
        () => {
          if (!cancelled) {
            setUpdateFailedSignature(signature);
          }
        },
      );

    return () => {
      cancelled = true;
    };
  }, [amountMinor, currency, elements, isDark, signature, updateRetryCount]);

  function handleRetryUpdate(): void {
    setUpdateFailedSignature(null);
    setUpdateRetryCount((count) => count + 1);
  }

  async function handlePay(): Promise<void> {
    if (
      submitting ||
      disabled ||
      updateFailed ||
      syncedSignature !== signature
    ) {
      return;
    }

    setPaymentError(null);

    if (!onBeforeSubmit()) {
      return;
    }

    if (!stripe || !elements) {
      setPaymentError("Payment form is still loading. Try again in a moment.");
      return;
    }

    setSubmitting(true);
    try {
      const submitResult = await elements.submit();
      if (submitResult.error) {
        setPaymentError(
          submitResult.error.message ??
            "Check your payment details and try again.",
        );
        return;
      }

      const created = await onCreateOrder();
      if (!created) {
        return;
      }

      const returnUrl = `${window.location.origin}/checkout/complete?order=${encodeURIComponent(created.orderNumber)}`;

      const confirmResult = await stripe.confirmPayment({
        elements,
        clientSecret: created.clientSecret,
        confirmParams: {
          return_url: returnUrl,
        },
        redirect: "if_required",
      });

      if (confirmResult.error) {
        setPaymentError(
          confirmResult.error.message ??
            "Your payment could not be completed. Try again.",
        );
        return;
      }

      onConfirmedWithoutRedirect(created.orderNumber);
    } catch {
      setPaymentError(
        "We could not complete your payment right now. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-surface p-4">
        <PaymentElement
          options={{ layout: "tabs" }}
          onLoadError={onLoadError}
        />
      </div>

      {updateFailed ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-lg border border-destructive bg-destructive/10 p-3.5 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <span>
              We could not update the payment form for your latest order total.
              Please try again.
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRetryUpdate}
            className="min-h-[44px] shrink-0 bg-card text-foreground"
          >
            Try again
          </Button>
        </div>
      ) : null}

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
        disabled={payDisabled}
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

/**
 * Renders Stripe's deferred mode `<Elements>` provider and `<PaymentElement>`,
 * keeping amount, currency, allowed payment method types, and theme tokens
 * synced without unmounting on country or currency changes (AC-6, AC-7, AC-18).
 */
export function StripePaymentSection({
  publishableKey,
  amountMinor,
  currency,
  payLabel,
  disabled,
  onBeforeSubmit,
  onCreateOrder,
  onConfirmedWithoutRedirect,
}: StripePaymentSectionProps) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const [retryCount, setRetryCount] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [stripePromise, setStripePromise] = useState<Promise<Stripe | null>>(
    () => getStripePromise(publishableKey),
  );

  // Initial options seed `<Elements>` once per mount/retry; subsequent updates flow through `elements.update`.
  const [initialOptions, setInitialOptions] =
    useState<StripeElementsOptionsMode>(() =>
      buildInitialElementsOptions(amountMinor, currency, isDark),
    );

  // Prevent `@stripe/react-stripe-js` from creating an unhandled rejection when `loadStripe` rejects.
  const elementsStripePromise = useMemo(
    () => stripePromise.catch(() => null),
    [stripePromise],
  );

  useEffect(() => {
    let cancelled = false;
    stripePromise.then(
      (instance) => {
        if (!cancelled && instance === null) {
          setLoadFailed(true);
        }
      },
      () => {
        if (!cancelled) {
          setLoadFailed(true);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [stripePromise]);

  function handleRetryLoad(): void {
    clearStripePromise(publishableKey);
    setLoadFailed(false);
    setInitialOptions(
      buildInitialElementsOptions(amountMinor, currency, isDark),
    );
    setRetryCount((count) => count + 1);
    setStripePromise(getStripePromise(publishableKey));
  }

  if (loadFailed) {
    return (
      <div className="space-y-4">
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-lg border border-destructive bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="mt-0.5 size-4 shrink-0"
              aria-hidden="true"
            />
            <span>
              We could not load the payment form. Check your connection or ad
              blocker and try again.
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRetryLoad}
            className="min-h-[44px] shrink-0 bg-card text-foreground"
          >
            Try again
          </Button>
        </div>

        <Button
          type="button"
          disabled
          className="min-h-[44px] w-full text-base font-medium"
        >
          <Lock className="size-4" aria-hidden="true" />
          <span>{payLabel}</span>
        </Button>
      </div>
    );
  }

  return (
    <Elements
      key={`${publishableKey}:${String(retryCount)}`}
      stripe={elementsStripePromise}
      options={initialOptions}
    >
      <InnerStripePaymentForm
        amountMinor={amountMinor}
        currency={currency}
        payLabel={payLabel}
        disabled={disabled}
        isDark={isDark}
        onBeforeSubmit={onBeforeSubmit}
        onCreateOrder={onCreateOrder}
        onConfirmedWithoutRedirect={onConfirmedWithoutRedirect}
        onLoadError={() => {
          setLoadFailed(true);
        }}
      />
    </Elements>
  );
}
