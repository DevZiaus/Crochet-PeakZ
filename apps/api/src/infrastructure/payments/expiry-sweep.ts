import type { ConfirmPaymentDependencies } from "../../application/checkout/confirm-payment.js";
import { expireStaleOrdersBatch } from "../../application/checkout/expire-orders.js";

/** Default interval between in process expiry sweeps (60 seconds). */
export const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

/** Handle returned by `startOrderExpirySweep` for graceful shutdown. */
export interface OrderExpirySweepHandle {
  /** Stops future ticks and waits for any active tick to finish. */
  stop(): Promise<void>;
}

/**
 * Starts the 60 second in process sweep expiring unpaid `PENDING_PAYMENT`
 * orders past `expiresAt`. Guards against overlapping ticks, unrefs the timer
 * so it never blocks process shutdown, and drains any active tick on `stop()`.
 */
export function startOrderExpirySweep(
  deps: ConfirmPaymentDependencies,
  intervalMs = EXPIRY_SWEEP_INTERVAL_MS,
): OrderExpirySweepHandle {
  let stopped = false;
  let running = false;
  let activeTick: Promise<void> | null = null;

  const runTick = async (): Promise<void> => {
    try {
      await expireStaleOrdersBatch(deps, undefined, () => stopped);
    } catch (error) {
      deps.logger.error("checkout.expiry_sweep_tick_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const tick = (): void => {
    if (stopped || running) {
      return;
    }
    running = true;
    const current = runTick().finally(() => {
      running = false;
      if (activeTick === current) {
        activeTick = null;
      }
    });
    activeTick = current;
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();

  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      if (activeTick !== null) {
        await activeTick;
      }
    },
  };
}
