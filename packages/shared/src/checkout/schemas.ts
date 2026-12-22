import { z } from "zod";
import { currencySchema } from "../schemas/index.js";
import {
  isValidCountryCode,
  ORDER_NOTES_MAX,
  ORDER_NUMBER_PATTERN,
} from "./constants.js";

const PHONE_ALLOWED_PATTERN = /^[0-9+\-\s()]+$/;
const PHONE_MIN_DIGITS = 7;

function countDigits(value: string): number {
  let digits = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      digits += 1;
    }
  }
  return digits;
}

function optionalNullableTrimmedString(
  maxLength: number,
  fieldLabel: string,
): z.ZodType<string | null, string | null | undefined> {
  return z
    .string()
    .nullable()
    .optional()
    .transform((value): string | null => {
      if (value === null || value === undefined) {
        return null;
      }
      const trimmed = value.trim();
      return trimmed.length === 0 ? null : trimmed;
    })
    .refine(
      (value) => value === null || value.length <= maxLength,
      `${fieldLabel} must be at most ${String(maxLength)} characters`,
    );
}

/**
 * Zod schema validating a customer shipping address submitted at checkout.
 * Trims all strings, normalizes blank optional fields to `null`, validates phone
 * format and digit count, and requires an ISO 3166-1 alpha-2 country code.
 */
export const orderAddressInputSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Full name must be at least 2 characters")
    .max(100, "Full name must be at most 100 characters"),
  phone: z
    .string()
    .trim()
    .min(7, "Phone number must be at least 7 characters")
    .max(20, "Phone number must be at most 20 characters")
    .regex(
      PHONE_ALLOWED_PATTERN,
      "Phone number may contain only digits, spaces, +, -, and parentheses",
    )
    .refine(
      (value) => countDigits(value) >= PHONE_MIN_DIGITS,
      "Phone number must include at least 7 digits",
    ),
  streetAddress: z
    .string()
    .trim()
    .min(5, "Street address must be at least 5 characters")
    .max(200, "Street address must be at most 200 characters"),
  city: z
    .string()
    .trim()
    .min(2, "City must be at least 2 characters")
    .max(100, "City must be at most 100 characters"),
  stateDivision: optionalNullableTrimmedString(100, "State or division"),
  postalCode: optionalNullableTrimmedString(20, "Postal code"),
  countryCode: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .refine(isValidCountryCode, "Choose a valid country"),
});

/**
 * Zod schema validating a persisted order address snapshot (including the
 * server derived `countryName`).
 */
export const orderAddressSchema = orderAddressInputSchema.extend({
  countryName: z
    .string()
    .trim()
    .min(1, "Country name is required")
    .max(100, "Country name is too long"),
});

/**
 * Zod schema validating query parameters for `GET /api/checkout`.
 */
export const checkoutQuerySchema = z.object({
  currency: currencySchema.optional(),
  country: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .refine(isValidCountryCode, "Choose a valid country")
    .optional(),
});

/**
 * Zod schema validating the request body for `POST /api/checkout/orders`.
 */
export const createCheckoutOrderSchema = z.object({
  currency: currencySchema,
  shippingAddress: orderAddressInputSchema,
  notes: optionalNullableTrimmedString(ORDER_NOTES_MAX, "Order notes"),
  expectedTotal: z
    .number("Expected total must be a valid number")
    .nonnegative("Expected total cannot be negative"),
});

/**
 * Zod schema validating the `:orderNumber` route parameter on checkout order reads.
 */
export const orderNumberParamSchema = z.object({
  orderNumber: z
    .string()
    .regex(ORDER_NUMBER_PATTERN, "Order number format is invalid"),
});

/**
 * Zod schema validating the request body for the test only Stripe event trigger.
 */
export const fakeStripeEventBodySchema = z.object({
  orderNumber: z
    .string()
    .regex(ORDER_NUMBER_PATTERN, "Order number format is invalid"),
  outcome: z.enum(["succeeded", "failed"]),
});

/** Inferred input type for `checkoutQuerySchema`. */
export type CheckoutQuery = z.infer<typeof checkoutQuerySchema>;

/** Inferred input type for `createCheckoutOrderSchema`. */
export type CreateCheckoutOrderInput = z.infer<
  typeof createCheckoutOrderSchema
>;

/** Inferred input type for `orderNumberParamSchema`. */
export type OrderNumberParam = z.infer<typeof orderNumberParamSchema>;

/** Inferred input type for `fakeStripeEventBodySchema`. */
export type FakeStripeEventBody = z.infer<typeof fakeStripeEventBodySchema>;
