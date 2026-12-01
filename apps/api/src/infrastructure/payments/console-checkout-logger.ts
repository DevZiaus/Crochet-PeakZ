import type { CheckoutLogger } from "../../application/checkout/ports.js";

/**
 * Structured console logger for checkout and webhook lifecycle transitions.
 * Emits single line JSON records with order numbers, PaymentIntent IDs, and
 * event IDs (never PII or secrets).
 */
export const consoleCheckoutLogger: CheckoutLogger = {
  info(event, fields) {
    console.info(JSON.stringify({ level: "info", event, ...fields }));
  },
  warn(event, fields) {
    console.warn(JSON.stringify({ level: "warn", event, ...fields }));
  },
  error(event, fields) {
    console.error(JSON.stringify({ level: "error", event, ...fields }));
  },
};
