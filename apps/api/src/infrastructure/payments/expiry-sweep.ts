import type { ConfirmPaymentDependencies } from "../../application/checkout/confirm-payment.js";
import { expireStaleOrdersBatch } from "../../application/checkout/expire-orders.js";

/** Default interval between in process expiry sweeps (60 seconds). */
export const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

/** Handle returned by `startOrderExpirySweep` for graceful shutdown. */
export interface OrderExpirySweepHandle {
  stop(): void;
}

/**
 * Starts the 60 second in process sweep expiring unpaid `PENDING_PAYMENT`
 * orders past `expiresAt`. Guards against overlapping ticks and unrefs the
 * timer so it never blocks process shutdown.
 */
export function startOrderExpirySweep(
  deps: ConfirmPaymentDependencies,
  intervalMs = EXPIRY_SWEEP_INTERVAL_MS,
): OrderExpirySweepHandle {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    try {
      await expireStaleOrdersBatch(deps);
    } catch (error) {
      deps.logger.error("checkout.expiry_sweep_tick_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
