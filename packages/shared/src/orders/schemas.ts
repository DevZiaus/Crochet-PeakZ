import { z } from "zod";
import { ORDER_NUMBER_PATTERN } from "../checkout/constants.js";

/** Validates an already normalized order number. */
export const normalizedOrderNumberSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(ORDER_NUMBER_PATTERN, "Order number format is invalid");

/** Parses an order number input by trimming and uppercasing before validation. */
export const normalizedOrderNumberInputSchema = z.object({
  orderNumber: normalizedOrderNumberSchema,
});
