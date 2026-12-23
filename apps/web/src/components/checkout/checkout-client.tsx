"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  Truck,
} from "lucide-react";
import {
  COUNTRIES,
  DEFAULT_COUNTRY_CODE,
  ORDER_NOTES_MAX,
  orderAddressInputSchema,
  toMinorUnits,
  type CheckoutOrderCreateResponseDto,
  type CheckoutPayloadDto,
  type CheckoutQuoteDto,
  type CurrencyCode,
  type OrderAddressInput,
  type PaymentMode,
} from "@crochet-peakz/shared";
import { Breadcrumbs } from "@/components/breadcrumbs";
import { useOptionalCart } from "@/components/cart/cart-provider";
import { CheckoutSkeleton } from "@/components/checkout/checkout-skeleton";
import { FakePaymentForm } from "@/components/checkout/fake-payment-form";
import { StripePaymentSection } from "@/components/checkout/stripe-payment-section";
import { Container } from "@/components/container";
import { useCurrency } from "@/components/currency/currency-provider";
import { FormField } from "@/components/form-field";
import { PageHeader } from "@/components/page-header";
import { formatPrice } from "@/components/price-display";
import { ProductImage } from "@/components/product-image";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  CheckoutApiError,
  fetchCheckoutQuote,
  postCheckoutOrder,
  postResendVerification,
} from "@/lib/checkout/client";

type AddressFieldKey =
  | "fullName"
  | "phone"
  | "streetAddress"
  | "city"
  | "stateDivision"
  | "postalCode"
  | "countryCode"
  | "notes";

interface AddressFormState {
  fullName: string;
  phone: string;
  streetAddress: string;
  city: string;
  stateDivision: string;
  postalCode: string;
  countryCode: string;
  notes: string;
}

const FIELD_META: Record<AddressFieldKey, { id: string; label: string }> = {
  fullName: { id: "checkout-full-name", label: "Full name" },
  phone: { id: "checkout-phone", label: "Phone" },
  streetAddress: { id: "checkout-street-address", label: "Street address" },
  city: { id: "checkout-city", label: "City" },
  stateDivision: { id: "checkout-state-division", label: "State or division" },
  postalCode: { id: "checkout-postal-code", label: "Postal code" },
  countryCode: { id: "checkout-country", label: "Country" },
  notes: { id: "checkout-notes", label: "Order notes" },
};

const FIELD_ORDER: readonly AddressFieldKey[] = [
  "fullName",
  "phone",
  "streetAddress",
  "city",
  "stateDivision",
  "postalCode",
  "countryCode",
  "notes",
];

function extractLoweredMap(quote: CheckoutQuoteDto): Record<string, number> {
  const next: Record<string, number> = {};
  for (const line of quote.lines) {
    if (line.status === "LOWERED") {
      next[line.variantId] = line.quantity;
    }
  }
  for (const adj of quote.adjustments) {
    if (adj.kind === "LOWERED" && typeof adj.quantity === "number") {
      next[adj.variantId] = adj.quantity;
    }
  }
  return next;
}

function validateFormState(state: AddressFormState): {
  errors: Partial<Record<AddressFieldKey, string>>;
  address: OrderAddressInput | null;
  notes: string | null;
} {
  const errors: Partial<Record<AddressFieldKey, string>> = {};
  const parsed = orderAddressInputSchema.safeParse({
    fullName: state.fullName,
    phone: state.phone,
    streetAddress: state.streetAddress,
    city: state.city,
    stateDivision: state.stateDivision,
    postalCode: state.postalCode,
    countryCode: state.countryCode,
  });

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as AddressFieldKey | undefined;
      if (key && !errors[key]) {
        errors[key] = issue.message;
      }
    }
  }

  const trimmedNotes = state.notes.trim();
  if (trimmedNotes.length > ORDER_NOTES_MAX) {
    errors.notes = `Order notes must be at most ${String(ORDER_NOTES_MAX)} characters`;
  }

  const hasErrors = Object.keys(errors).length > 0;
  return {
    errors,
    address: !hasErrors && parsed.success ? parsed.data : null,
    notes: trimmedNotes.length === 0 ? null : trimmedNotes,
  };
}

/** Props for {@link CheckoutClient}. */
export interface CheckoutClientProps {
  initialPayload: CheckoutPayloadDto;
  effectivePaymentMode: PaymentMode;
  stripePublishableKey: string | null;
}

/**
 * Interactive one page checkout experience (`Shipping address`, `Shipping`,
 * `Order summary`, `Order notes`, `Payment`) meeting Spec 0009 AC-2 through
 * AC-11, AC-17, and AC-18.
 */
export function CheckoutClient({
  initialPayload,
  effectivePaymentMode,
  stripePublishableKey,
}: CheckoutClientProps) {
  const router = useRouter();
  const activeCurrency = useCurrency();
  const cart = useOptionalCart();

  const [email] = useState(initialPayload.context.email);
  const [emailVerified, setEmailVerified] = useState(
    initialPayload.context.emailVerified,
  );
  const [paymentMode, setPaymentMode] =
    useState<PaymentMode>(effectivePaymentMode);
  const [quote, setQuote] = useState<CheckoutQuoteDto>(initialPayload.quote);
  const [loweredNotices, setLoweredNotices] = useState<Record<string, number>>(
    () => extractLoweredMap(initialPayload.quote),
  );

  const [form, setForm] = useState<AddressFormState>(() => {
    const prefill = initialPayload.context.prefillAddress;
    return {
      fullName: prefill.fullName ?? "",
      phone: prefill.phone ?? "",
      streetAddress: prefill.streetAddress ?? "",
      city: prefill.city ?? "",
      stateDivision: prefill.stateDivision ?? "",
      postalCode: prefill.postalCode ?? "",
      countryCode:
        initialPayload.quote.countryCode ||
        prefill.countryCode ||
        DEFAULT_COUNTRY_CODE,
      notes: "",
    };
  });

  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<AddressFieldKey, string>>
  >({});
  const [showErrorSummary, setShowErrorSummary] = useState(false);
  const [requoting, setRequoting] = useState(false);
  const [requoteError, setRequoteError] = useState<string | null>(null);
  const [paymentSubmitting, setPaymentSubmitting] = useState(false);
  const paymentSubmittingRef = useRef(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [driftAlert, setDriftAlert] = useState<null | {
    kind: "changed" | "unavailable";
  }>(null);
  const [announcement, setAnnouncement] = useState("");

  // Email verification resend state (AC-3)
  const [resendingEmail, setResendingEmail] = useState(false);
  const [resendMessage, setResendMessage] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);

  // Merge wait synchronization state (AC-2)
  const cartReady = cart ? cart.accountReady : true;
  const cartMergeVersion = cart?.mergeVersion ?? 0;
  const cartMergeFailed = cart?.mergeFailed ?? false;
  const initialEmptyCart = initialPayload.quote.lines.length === 0;
  const [handledMergeVersion, setHandledMergeVersion] = useState(
    initialEmptyCart ? 0 : cartMergeVersion,
  );
  const [mergeRequoteFailed, setMergeRequoteFailed] = useState(false);
  const inFlightMergeVersionRef = useRef(
    initialEmptyCart ? 0 : cartMergeVersion,
  );
  const requoteSeqRef = useRef(0);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);
  const driftAlertRef = useRef<HTMLDivElement | null>(null);

  const mergeLoweredFromQuote = useCallback((nextQuote: CheckoutQuoteDto) => {
    const incoming = extractLoweredMap(nextQuote);
    if (Object.keys(incoming).length > 0) {
      setLoweredNotices((prev) => ({ ...prev, ...incoming }));
    }
  }, []);

  const performRequote = useCallback(
    async (
      currency: CurrencyCode,
      country: string,
      announceChange: boolean,
      options: { allowDuringSubmission?: boolean } = {},
    ): Promise<CheckoutQuoteDto | null> => {
      // A quote change during confirmation could move the amount away from the
      // PaymentIntent being confirmed. Freeze requotes until submission ends,
      // except for recovery after a rejected order, where no PaymentIntent was
      // created yet.
      if (paymentSubmittingRef.current && !options.allowDuringSubmission) {
        return null;
      }
      const seq = ++requoteSeqRef.current;
      setRequoting(true);
      setRequoteError(null);
      try {
        const nextPayload = await fetchCheckoutQuote({ currency, country });
        if (seq !== requoteSeqRef.current) {
          return null;
        }
        setEmailVerified(nextPayload.context.emailVerified);
        setPaymentMode(
          nextPayload.context.paymentMode === "stripe" && !stripePublishableKey
            ? "disabled"
            : nextPayload.context.paymentMode,
        );
        setQuote(nextPayload.quote);
        mergeLoweredFromQuote(nextPayload.quote);
        if (announceChange) {
          const totalLabel =
            nextPayload.quote.total !== null
              ? formatPrice(nextPayload.quote.total, nextPayload.quote.currency)
              : "unavailable";
          setAnnouncement(`Order summary updated. Total is ${totalLabel}.`);
        }
        return nextPayload.quote;
      } catch (error) {
        if (seq !== requoteSeqRef.current) {
          return null;
        }
        setRequoteError(
          error instanceof Error
            ? error.message
            : "Could not refresh shipping and totals. Try again.",
        );
        return null;
      } finally {
        if (seq === requoteSeqRef.current) {
          setRequoting(false);
        }
      }
    },
    [mergeLoweredFromQuote, stripePublishableKey],
  );

  const needsMergeRequote = cartMergeVersion > handledMergeVersion;

  // If CartProvider completed a visitor cart merge after mount, requote once before checking redirect (AC-2).
  useEffect(() => {
    if (!cartReady || !needsMergeRequote) {
      return;
    }
    if (cartMergeVersion > inFlightMergeVersionRef.current) {
      inFlightMergeVersionRef.current = cartMergeVersion;
      const targetVersion = cartMergeVersion;
      let cancelled = false;
      let completed = false;
      queueMicrotask(() => {
        if (cancelled) {
          return;
        }
        setMergeRequoteFailed(false);
        void performRequote(activeCurrency, form.countryCode, false).then(
          (nextQuote) => {
            if (cancelled) {
              return;
            }
            completed = true;
            if (nextQuote !== null) {
              setHandledMergeVersion(targetVersion);
              setMergeRequoteFailed(false);
            } else {
              setMergeRequoteFailed(true);
            }
          },
        );
      });
      return () => {
        cancelled = true;
        if (!completed && inFlightMergeVersionRef.current === targetVersion) {
          inFlightMergeVersionRef.current = handledMergeVersion;
        }
      };
    }
    return;
  }, [
    activeCurrency,
    cartMergeVersion,
    cartReady,
    form.countryCode,
    handledMergeVersion,
    needsMergeRequote,
    performRequote,
  ]);

  const handleRetryRequote = useCallback(async (): Promise<void> => {
    const targetVersion = cartMergeVersion;
    const isMergeRetry = targetVersion > handledMergeVersion;
    if (isMergeRetry) {
      setMergeRequoteFailed(false);
    }
    const nextQuote = await performRequote(
      activeCurrency,
      form.countryCode,
      !isMergeRetry,
    );
    if (isMergeRetry) {
      if (nextQuote !== null) {
        setHandledMergeVersion(targetVersion);
        setMergeRequoteFailed(false);
      } else {
        setMergeRequoteFailed(true);
      }
    }
  }, [
    activeCurrency,
    cartMergeVersion,
    form.countryCode,
    handledMergeVersion,
    performRequote,
  ]);

  // Redirect empty or unavailable carts to /cart ONLY after CartProvider finishes merging
  // and the post merge quote has succeeded (never from a stale pre merge quote, AC-2).
  const hasCartBlocker =
    quote.blockers.includes("CART_EMPTY") ||
    quote.blockers.includes("CART_HAS_UNAVAILABLE_ITEMS");

  const shouldRedirectToCart =
    cartReady &&
    !cartMergeFailed &&
    !needsMergeRequote &&
    !mergeRequoteFailed &&
    !requoting &&
    driftAlert === null &&
    hasCartBlocker;

  useEffect(() => {
    if (shouldRedirectToCart) {
      router.replace("/cart");
    }
  }, [router, shouldRedirectToCart]);

  // Requote automatically when the storefront currency switcher changes currency (AC-6).
  // While a payment is submitting, hold the quote still so the order and the
  // PaymentIntent keep the displayed amount. This effect runs again after
  // submission clears and applies any currency switch made in the meantime.
  useEffect(() => {
    if (!cartReady || needsMergeRequote || paymentSubmitting) {
      return;
    }
    if (activeCurrency !== quote.currency) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) {
          void performRequote(activeCurrency, form.countryCode, true);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    return;
  }, [
    activeCurrency,
    cartReady,
    form.countryCode,
    needsMergeRequote,
    paymentSubmitting,
    performRequote,
    quote.currency,
  ]);

  const orderedErrorEntries = useMemo(
    () =>
      FIELD_ORDER.filter((key) => Boolean(fieldErrors[key])).map((key) => ({
        key,
        id: FIELD_META[key].id,
        label: FIELD_META[key].label,
        message: fieldErrors[key] ?? "",
      })),
    [fieldErrors],
  );

  function handleFieldChange(key: AddressFieldKey, value: string): void {
    // The payment form snapshots the address when it creates the order. Keep the
    // fields still while an attempt is in flight so an edit cannot land after
    // that snapshot and persist details the customer never reviewed.
    if (paymentSubmittingRef.current) {
      return;
    }
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (fieldErrors[key]) {
        const { errors } = validateFormState(next);
        setFieldErrors((prevErrors) => ({
          ...prevErrors,
          [key]: errors[key],
        }));
      }
      return next;
    });
  }

  function handleFieldBlur(key: AddressFieldKey): void {
    const { errors } = validateFormState(form);
    setFieldErrors((prev) => ({
      ...prev,
      [key]: errors[key],
    }));
  }

  function handleCountryChange(nextCountry: string): void {
    // Locked while a payment is submitting so the quote never moves mid confirmation.
    if (paymentSubmittingRef.current) {
      return;
    }
    setForm((prev) => ({ ...prev, countryCode: nextCountry }));
    setFieldErrors((prev) => ({ ...prev, countryCode: undefined }));
    setDriftAlert(null);
    setOrderError(null);
    void performRequote(activeCurrency, nextCountry, true);
  }

  // Marks a payment attempt as in flight for the requote freeze and returns the
  // quote signature for this render, which the payment form re checks before
  // submitting and before confirming so a mid flight quote change cannot slip by.
  const handleSubmissionStateChange = useCallback(
    (submitting: boolean): void => {
      paymentSubmittingRef.current = submitting;
      setPaymentSubmitting(submitting);
    },
    [],
  );

  // Matches the minor unit amount and currency the payment form stamps into its
  // own Elements signature, so a drift between the two is always visible.
  const quoteSignature =
    quote.total !== null
      ? `${String(toMinorUnits(quote.total))}:${quote.currency}`
      : `0:${quote.currency}`;

  const quoteStale =
    requoteError !== null ||
    quote.currency !== activeCurrency ||
    quote.countryCode.trim().toUpperCase() !==
      form.countryCode.trim().toUpperCase();

  function handleBeforeSubmit(): boolean {
    if (
      !cartReady ||
      needsMergeRequote ||
      mergeRequoteFailed ||
      requoting ||
      quoteStale
    ) {
      return false;
    }

    setOrderError(null);
    const { errors } = validateFormState(form);
    setFieldErrors(errors);

    if (Object.keys(errors).length > 0) {
      setShowErrorSummary(true);
      requestAnimationFrame(() => {
        errorSummaryRef.current?.focus();
      });
      return false;
    }

    setShowErrorSummary(false);
    return true;
  }

  async function handleCreateOrder(): Promise<CheckoutOrderCreateResponseDto | null> {
    if (
      !cartReady ||
      needsMergeRequote ||
      mergeRequoteFailed ||
      requoting ||
      quoteStale
    ) {
      return null;
    }

    const { address, notes } = validateFormState(form);
    if (!address || quote.total === null) {
      return null;
    }

    setOrderError(null);

    try {
      const created = await postCheckoutOrder({
        currency: quote.currency,
        shippingAddress: address,
        notes,
        expectedTotal: quote.total,
      });
      setDriftAlert(null);
      return created;
    } catch (error) {
      if (error instanceof CheckoutApiError) {
        if (error.code === "PAYMENT_IN_PROGRESS") {
          const orderNumber = error.getOrderNumberDetail();
          if (orderNumber) {
            router.push(
              `/checkout/complete?order=${encodeURIComponent(orderNumber)}`,
            );
            return null;
          }
        }

        if (error.code === "CHECKOUT_CHANGED") {
          const applyDriftQuote = (nextQuote: CheckoutQuoteDto): void => {
            const unavailable =
              nextQuote.blockers.includes("CART_EMPTY") ||
              nextQuote.blockers.includes("CART_HAS_UNAVAILABLE_ITEMS");
            setDriftAlert({ kind: unavailable ? "unavailable" : "changed" });
            setAnnouncement(
              unavailable
                ? "Some items in your cart are no longer available."
                : "Your order changed. Review the new total and press Pay again.",
            );
            requestAnimationFrame(() => {
              driftAlertRef.current?.focus();
            });
          };

          const freshQuote = error.getQuoteDetail();
          if (freshQuote) {
            setQuote(freshQuote);
            mergeLoweredFromQuote(freshQuote);
            applyDriftQuote(freshQuote);
            return null;
          }

          // Server could not attach a fresh quote transiently; hold the drift
          // state across the requote so empty/unavailable carts show the drift
          // alert rather than redirecting mid-flight.
          setDriftAlert({ kind: "changed" });
          const reloadedQuote = await performRequote(
            activeCurrency,
            form.countryCode,
            false,
            { allowDuringSubmission: true },
          );
          if (reloadedQuote) {
            applyDriftQuote(reloadedQuote);
            return null;
          }

          setDriftAlert(null);
          setOrderError(error.message);
          return null;
        }

        if (error.code === "EMAIL_UNVERIFIED") {
          setEmailVerified(false);
          return null;
        }

        if (error.code === "PAYMENTS_DISABLED") {
          setPaymentMode("disabled");
          return null;
        }

        if (error.status === 429 && error.retryAfterSeconds) {
          setOrderError(
            `Too many payment attempts. Please wait ${String(error.retryAfterSeconds)} seconds and try again.`,
          );
          return null;
        }

        setOrderError(error.message);
        return null;
      }

      setOrderError("Could not start your payment. Please try again.");
      return null;
    }
  }

  function handleConfirmedWithoutRedirect(orderNumber: string): void {
    router.push(`/checkout/complete?order=${encodeURIComponent(orderNumber)}`);
  }

  async function handleResendVerification(): Promise<void> {
    if (resendingEmail) {
      return;
    }
    setResendingEmail(true);
    setResendMessage(null);
    setResendError(null);
    try {
      const result = await postResendVerification(email);
      if (result.ok) {
        setResendMessage("Check your inbox for a new link");
      } else if (result.retryAfterSeconds) {
        setResendError(
          `Please wait ${String(result.retryAfterSeconds)} seconds before requesting another verification link.`,
        );
      } else {
        setResendError(result.message);
      }
    } finally {
      setResendingEmail(false);
    }
  }

  // Retry a failed sign in visitor cart merge so the guest lines reach the
  // server cart before checkout reads a quote.
  const handleRetryCartSync = useCallback(async (): Promise<void> => {
    await cart?.refreshCart();
  }, [cart]);

  const retryingCartSync = cartMergeFailed
    ? Boolean(cart?.revalidating)
    : requoting;

  // Show skeleton while waiting for initial visitor cart merge or during redirect to /cart.
  if (
    (!cartReady && hasCartBlocker) ||
    (needsMergeRequote && !mergeRequoteFailed) ||
    shouldRedirectToCart
  ) {
    return <CheckoutSkeleton />;
  }

  // If the sign in cart merge failed, or the post merge requote failed while
  // our quote is still the stale pre merge empty quote, keep a clear retryable
  // checkout error instead of redirecting to /cart (AC-2).
  if (cartMergeFailed || (mergeRequoteFailed && hasCartBlocker)) {
    return (
      <Container className="py-10 sm:py-14">
        <div className="mx-auto max-w-3xl space-y-6">
          <Breadcrumbs
            items={[{ label: "Cart", href: "/cart" }, { label: "Checkout" }]}
          />
          <PageHeader
            title="Checkout"
            description="Confirm your shipping details and complete payment securely."
          >
            <Button asChild variant="outline" className="min-h-[44px]">
              <Link href="/cart">
                <ArrowLeft className="size-4" aria-hidden="true" />
                <span>Back to cart</span>
              </Link>
            </Button>
          </PageHeader>
          <div
            role="alert"
            className="rounded-xl border border-destructive bg-destructive/10 p-6 text-sm text-destructive"
          >
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <AlertCircle
                  className="mt-0.5 size-5 shrink-0"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="font-semibold">
                    {cartMergeFailed
                      ? "Could not merge your saved cart into this account"
                      : "Could not load your updated cart for checkout"}
                  </p>
                  <p>
                    {cartMergeFailed
                      ? "Your browser cart items are still saved. Try again before paying."
                      : (requoteError ??
                        "Could not refresh shipping and totals. Try again.")}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={retryingCartSync}
                onClick={() => {
                  void (cartMergeFailed
                    ? handleRetryCartSync()
                    : handleRetryRequote());
                }}
                className="min-h-[44px] shrink-0 bg-card text-foreground"
              >
                {retryingCartSync ? (
                  <>
                    <Loader2
                      className="size-4 animate-spin"
                      aria-hidden="true"
                    />
                    <span>Retrying...</span>
                  </>
                ) : (
                  <span>Try again</span>
                )}
              </Button>
            </div>
          </div>
        </div>
      </Container>
    );
  }

  const shippingUnavailable = quote.shipping === null || quote.total === null;
  const cartUnavailableAfterDrift =
    driftAlert?.kind === "unavailable" || hasCartBlocker;
  const payDisabled =
    !emailVerified ||
    paymentMode === "disabled" ||
    shippingUnavailable ||
    cartUnavailableAfterDrift ||
    !cartReady ||
    needsMergeRequote ||
    cartMergeFailed ||
    mergeRequoteFailed ||
    requoting ||
    quoteStale;

  const payLabel =
    quote.total !== null
      ? `Pay ${formatPrice(quote.total, quote.currency)}`
      : "Pay";

  const amountMinor = quote.total !== null ? toMinorUnits(quote.total) : 0;

  return (
    <Container className="py-10 sm:py-14">
      <div className="mx-auto max-w-3xl space-y-6 lg:max-w-none">
        <Breadcrumbs
          items={[{ label: "Cart", href: "/cart" }, { label: "Checkout" }]}
        />

        <PageHeader
          title="Checkout"
          description="Confirm your shipping details and complete payment securely."
        >
          <Button asChild variant="outline" className="min-h-[44px]">
            <Link href="/cart">
              <ArrowLeft className="size-4" aria-hidden="true" />
              <span>Back to cart</span>
            </Link>
          </Button>
        </PageHeader>

        {/* Polite status announcements for country/currency requotes */}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
        >
          {announcement}
        </div>

        {/* Focused validation error summary (AC-4, AC-18) */}
        {showErrorSummary && orderedErrorEntries.length > 0 ? (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            className="rounded-xl border border-destructive bg-destructive/10 p-5 text-sm text-destructive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle
                className="mt-0.5 size-5 shrink-0"
                aria-hidden="true"
              />
              <div className="space-y-2">
                <p className="font-semibold">
                  Please fix the following details before paying:
                </p>
                <ul className="list-disc space-y-1 pl-5">
                  {orderedErrorEntries.map((entry) => (
                    <li key={entry.key}>
                      <a
                        href={`#${entry.id}`}
                        className="underline underline-offset-2 hover:opacity-80"
                      >
                        {entry.label}: {entry.message}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        ) : null}

        {/* Focused drift or unavailable cart alert (AC-9, AC-18) */}
        {driftAlert ? (
          <div
            ref={driftAlertRef}
            tabIndex={-1}
            role="alert"
            className="rounded-xl border border-destructive bg-destructive/10 p-5 text-sm text-destructive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 size-5 shrink-0"
                  aria-hidden="true"
                />
                <p className="font-medium">
                  {driftAlert.kind === "unavailable"
                    ? "Some items in your cart are no longer available."
                    : "Your order changed. Review the new total and press Pay again."}
                </p>
              </div>
              {driftAlert.kind === "unavailable" ? (
                <Button
                  asChild
                  variant="outline"
                  className="min-h-[44px] shrink-0"
                >
                  <Link href="/cart">Return to cart</Link>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Unverified email gate (AC-3) */}
        {!emailVerified ? (
          <div
            role="alert"
            className="rounded-xl border border-border bg-secondary p-5 text-secondary-foreground shadow-sm"
          >
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <Mail
                  className="mt-0.5 size-5 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="font-semibold text-foreground">
                    Verify your email to check out
                  </p>
                  <p className="text-sm text-muted-foreground">
                    Confirm{" "}
                    <span className="font-medium text-foreground">{email}</span>{" "}
                    before placing an order.
                  </p>
                  {resendMessage ? (
                    <p className="flex items-center gap-1.5 text-sm font-medium text-success">
                      <CheckCircle2
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                      <span>{resendMessage}</span>
                    </p>
                  ) : null}
                  {resendError ? (
                    <p className="text-sm font-medium text-destructive">
                      {resendError}
                    </p>
                  ) : null}
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={resendingEmail}
                onClick={() => {
                  void handleResendVerification();
                }}
                className="min-h-[44px] shrink-0 bg-card"
              >
                {resendingEmail ? (
                  <>
                    <Loader2
                      className="size-4 animate-spin"
                      aria-hidden="true"
                    />
                    <span>Sending...</span>
                  </>
                ) : (
                  <span>Resend verification email</span>
                )}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Mobile & tablet: stacked single column. Desktop (lg+): customer & cart info left, payment right. */}
        <div className="space-y-6 lg:grid lg:grid-cols-12 lg:items-start lg:gap-8 lg:space-y-0">
          <div className="min-w-0 space-y-6 lg:col-span-7">
            {/* Section 1: Shipping address */}
            <section
              aria-labelledby="checkout-address-heading"
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <div className="mb-5 flex items-baseline gap-3">
                <span className="text-xs font-semibold tracking-wider text-highlight uppercase">
                  01
                </span>
                <h2
                  id="checkout-address-heading"
                  className="font-heading text-xl font-semibold text-foreground"
                >
                  Shipping address
                </h2>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <FormField
                  label="Full name"
                  htmlFor={FIELD_META.fullName.id}
                  required
                  error={fieldErrors.fullName}
                >
                  <Input
                    value={form.fullName}
                    onChange={(e) => {
                      handleFieldChange("fullName", e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("fullName");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="name"
                    className="min-h-[44px]"
                  />
                </FormField>

                <FormField
                  label="Phone"
                  htmlFor={FIELD_META.phone.id}
                  required
                  error={fieldErrors.phone}
                >
                  <Input
                    type="tel"
                    value={form.phone}
                    onChange={(e) => {
                      handleFieldChange("phone", e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("phone");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="tel"
                    placeholder="+880 1XXX-XXXXXX"
                    className="min-h-[44px]"
                  />
                </FormField>

                <div className="md:col-span-2">
                  <FormField
                    label="Street address"
                    htmlFor={FIELD_META.streetAddress.id}
                    required
                    error={fieldErrors.streetAddress}
                  >
                    <Input
                      value={form.streetAddress}
                      onChange={(e) => {
                        handleFieldChange("streetAddress", e.target.value);
                      }}
                      onBlur={() => {
                        handleFieldBlur("streetAddress");
                      }}
                      disabled={paymentSubmitting}
                      aria-disabled={paymentSubmitting || undefined}
                      autoComplete="street-address"
                      className="min-h-[44px]"
                    />
                  </FormField>
                </div>

                <FormField
                  label="City"
                  htmlFor={FIELD_META.city.id}
                  required
                  error={fieldErrors.city}
                >
                  <Input
                    value={form.city}
                    onChange={(e) => {
                      handleFieldChange("city", e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("city");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="address-level2"
                    className="min-h-[44px]"
                  />
                </FormField>

                <FormField
                  label="State or division"
                  htmlFor={FIELD_META.stateDivision.id}
                  error={fieldErrors.stateDivision}
                >
                  <Input
                    value={form.stateDivision}
                    onChange={(e) => {
                      handleFieldChange("stateDivision", e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("stateDivision");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="address-level1"
                    className="min-h-[44px]"
                  />
                </FormField>

                <FormField
                  label="Postal code"
                  htmlFor={FIELD_META.postalCode.id}
                  error={fieldErrors.postalCode}
                >
                  <Input
                    value={form.postalCode}
                    onChange={(e) => {
                      handleFieldChange("postalCode", e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("postalCode");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="postal-code"
                    className="min-h-[44px]"
                  />
                </FormField>

                <FormField
                  label="Country"
                  htmlFor={FIELD_META.countryCode.id}
                  required
                  error={fieldErrors.countryCode}
                >
                  <select
                    value={form.countryCode}
                    onChange={(e) => {
                      handleCountryChange(e.target.value);
                    }}
                    onBlur={() => {
                      handleFieldBlur("countryCode");
                    }}
                    disabled={paymentSubmitting}
                    aria-disabled={paymentSubmitting || undefined}
                    autoComplete="country"
                    className="min-h-[44px] w-full rounded-md border border-input bg-card px-3 py-2 text-base text-foreground shadow-sm transition-colors duration-200 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive md:text-sm motion-reduce:transition-none"
                  >
                    {COUNTRIES.map((country) => (
                      <option key={country.code} value={country.code}>
                        {country.name}
                      </option>
                    ))}
                  </select>
                </FormField>
              </div>
            </section>

            {/* Section 2: Shipping */}
            <section
              aria-labelledby="checkout-shipping-heading"
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <div className="mb-4 flex items-baseline justify-between gap-3">
                <div className="flex items-baseline gap-3">
                  <span className="text-xs font-semibold tracking-wider text-highlight uppercase">
                    02
                  </span>
                  <h2
                    id="checkout-shipping-heading"
                    className="font-heading text-xl font-semibold text-foreground"
                  >
                    Shipping
                  </h2>
                </div>
                {requoting ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2
                      className="size-3.5 animate-spin"
                      aria-hidden="true"
                    />
                    <span>Updating...</span>
                  </span>
                ) : null}
              </div>

              {requoteError ? (
                <div
                  role="alert"
                  className="mb-3 flex flex-col gap-3 rounded-lg border border-destructive bg-destructive/10 p-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
                >
                  <span>{requoteError}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={requoting}
                    onClick={() => {
                      void handleRetryRequote();
                    }}
                    className="min-h-[44px] shrink-0 bg-card text-foreground"
                  >
                    Try again
                  </Button>
                </div>
              ) : null}

              {quote.shipping ? (
                <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-surface p-4">
                  <div className="flex items-center gap-3">
                    <Truck
                      className="size-5 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-medium text-foreground">
                        {quote.shipping.zoneName}
                      </p>
                      <p className="text-xs text-muted-foreground sm:text-sm">
                        Flat rate delivery
                      </p>
                    </div>
                  </div>
                  <span className="text-base font-semibold tabular-nums text-foreground">
                    {formatPrice(quote.shipping.amount, quote.currency)}
                  </span>
                </div>
              ) : (
                <div
                  role="alert"
                  className="flex items-center gap-2.5 rounded-lg border border-destructive bg-destructive/10 p-4 text-sm font-medium text-destructive"
                >
                  <AlertTriangle
                    className="size-5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>We can&apos;t ship to this country yet</span>
                </div>
              )}
            </section>

            {/* Section 3: Order summary */}
            <section
              aria-labelledby="checkout-summary-heading"
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <div className="mb-4 flex items-baseline gap-3">
                <span className="text-xs font-semibold tracking-wider text-highlight uppercase">
                  03
                </span>
                <h2
                  id="checkout-summary-heading"
                  className="font-heading text-xl font-semibold text-foreground"
                >
                  Order summary
                </h2>
              </div>

              <ul className="divide-y divide-border">
                {quote.lines.map((line) => {
                  const loweredQty =
                    line.status === "LOWERED"
                      ? line.quantity
                      : loweredNotices[line.variantId];
                  return (
                    <li
                      key={line.variantId}
                      className="flex items-start gap-4 py-4 first:pt-0"
                    >
                      <div className="relative size-16 shrink-0 overflow-hidden rounded-lg border border-border bg-secondary">
                        <ProductImage
                          src={line.imageUrl}
                          alt={
                            line.imageAlt ??
                            line.title ??
                            "Handmade crochet item"
                          }
                          sizes="64px"
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="truncate font-medium text-foreground">
                          {line.title ?? "Unavailable item"}
                        </p>
                        {line.variantLabel ? (
                          <p className="text-xs text-muted-foreground sm:text-sm">
                            {line.variantLabel}
                          </p>
                        ) : null}
                        <p className="text-xs text-muted-foreground sm:text-sm">
                          Qty {line.quantity}
                        </p>
                        {loweredQty !== undefined ? (
                          <p className="text-xs font-medium text-highlight sm:text-sm">
                            Only {loweredQty} left, quantity lowered
                          </p>
                        ) : null}
                      </div>
                      <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground sm:text-base">
                        {formatPrice(line.lineTotal, quote.currency)}
                      </span>
                    </li>
                  );
                })}
              </ul>

              <dl className="mt-4 space-y-2.5 border-t border-border pt-4 text-sm sm:text-base">
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-muted-foreground">Subtotal</dt>
                  <dd className="font-medium tabular-nums text-foreground">
                    {formatPrice(quote.subtotal, quote.currency)}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-4">
                  <dt className="text-muted-foreground">Shipping</dt>
                  <dd className="font-medium tabular-nums text-foreground">
                    {quote.shipping
                      ? formatPrice(quote.shipping.amount, quote.currency)
                      : "Unavailable"}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-4 border-t border-border pt-3 text-lg font-semibold">
                  <dt className="font-heading text-foreground">Total</dt>
                  <dd className="tabular-nums text-foreground">
                    {quote.total !== null
                      ? formatPrice(quote.total, quote.currency)
                      : "—"}
                  </dd>
                </div>
              </dl>
            </section>

            {/* Section 4: Order notes */}
            <section
              aria-labelledby="checkout-notes-heading"
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <div className="mb-4 flex items-baseline gap-3">
                <span className="text-xs font-semibold tracking-wider text-highlight uppercase">
                  04
                </span>
                <h2
                  id="checkout-notes-heading"
                  className="font-heading text-xl font-semibold text-foreground"
                >
                  Order notes
                </h2>
              </div>

              <FormField
                label="Order notes"
                htmlFor={FIELD_META.notes.id}
                description={`Optional gift message or delivery instructions (${String(form.notes.trim().length)} / ${String(ORDER_NOTES_MAX)} characters)`}
                error={fieldErrors.notes}
              >
                <Textarea
                  rows={3}
                  maxLength={ORDER_NOTES_MAX}
                  value={form.notes}
                  onChange={(e) => {
                    handleFieldChange("notes", e.target.value);
                  }}
                  onBlur={() => {
                    handleFieldBlur("notes");
                  }}
                  disabled={paymentSubmitting}
                  aria-disabled={paymentSubmitting || undefined}
                  placeholder="Add any delivery notes or gift instructions"
                  className="min-h-[88px]"
                />
              </FormField>
            </section>
          </div>

          <div className="min-w-0 lg:sticky lg:top-24 lg:col-span-5">
            {/* Section 5: Payment */}
            <section
              aria-labelledby="checkout-payment-heading"
              className="rounded-xl border border-border bg-card p-6 shadow-sm"
            >
              <div className="mb-4 flex items-baseline gap-3">
                <span className="text-xs font-semibold tracking-wider text-highlight uppercase">
                  05
                </span>
                <h2
                  id="checkout-payment-heading"
                  className="font-heading text-xl font-semibold text-foreground"
                >
                  Payment
                </h2>
              </div>

              <p className="mb-4 flex items-center gap-2 text-xs text-muted-foreground sm:text-sm">
                <ShieldCheck
                  className="size-4 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span>
                  Encrypted checkout powered by Stripe. Card details never touch
                  our servers.
                </span>
              </p>

              {orderError ? (
                <div
                  role="alert"
                  className="mb-4 flex items-start gap-2.5 rounded-lg border border-destructive bg-destructive/10 p-3.5 text-sm text-destructive"
                >
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{orderError}</span>
                </div>
              ) : null}

              {paymentMode === "disabled" ? (
                <div className="space-y-4">
                  <div className="rounded-lg border border-border bg-muted p-4 text-sm text-muted-foreground">
                    Payments are not set up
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
              ) : shippingUnavailable || amountMinor <= 0 ? (
                <Button
                  type="button"
                  disabled
                  className="min-h-[44px] w-full text-base font-medium"
                >
                  <Lock className="size-4" aria-hidden="true" />
                  <span>{payLabel}</span>
                </Button>
              ) : paymentMode === "fake" ? (
                <FakePaymentForm
                  currency={quote.currency}
                  payLabel={payLabel}
                  disabled={payDisabled}
                  onBeforeSubmit={handleBeforeSubmit}
                  onSubmissionStateChange={handleSubmissionStateChange}
                  onCreateOrder={handleCreateOrder}
                  onConfirmedWithoutRedirect={handleConfirmedWithoutRedirect}
                />
              ) : stripePublishableKey ? (
                <StripePaymentSection
                  publishableKey={stripePublishableKey}
                  amountMinor={amountMinor}
                  currency={quote.currency}
                  payLabel={payLabel}
                  disabled={payDisabled}
                  beforeSubmitSignature={() => quoteSignature}
                  onBeforeSubmit={handleBeforeSubmit}
                  onSubmissionStateChange={handleSubmissionStateChange}
                  onCreateOrder={handleCreateOrder}
                  onConfirmedWithoutRedirect={handleConfirmedWithoutRedirect}
                />
              ) : (
                <div className="space-y-4">
                  <div className="rounded-lg border border-border bg-muted p-4 text-sm text-muted-foreground">
                    Payments are not set up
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
              )}
            </section>
          </div>
        </div>
      </div>
    </Container>
  );
}
