import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmPaymentDependencies } from "../../application/checkout/confirm-payment.js";
import type {
  CheckoutLogger,
  CheckoutRepository,
  PaymentGateway,
} from "../../application/checkout/ports.js";
import {
  EXPIRY_SWEEP_INTERVAL_MS,
  startOrderExpirySweep,
} from "./expiry-sweep.js";

function makeLogger(): CheckoutLogger & {
  errors: Array<{ event: string; fields: Record<string, unknown> }>;
} {
  const errors: Array<{ event: string; fields: Record<string, unknown> }> = [];
  return {
    errors,
    info: () => undefined,
    warn: () => undefined,
    error: (event, fields) => {
      errors.push({ event, fields });
    },
  };
}

describe("startOrderExpirySweep (spec 0009 AC-13)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs expiry ticks on the configured interval, skips overlapping ticks, logs failures, and stops cleanly", async () => {
    let releaseFirstTick: (() => void) | null = null;
    let callCount = 0;

    const findExpiredPendingOrderIds = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<string[]>((resolve) => {
          releaseFirstTick = () => {
            resolve([]);
          };
        });
      }
      if (callCount === 2) {
        return Promise.reject(new Error("db connection lost"));
      }
      return Promise.resolve([]);
    });

    const logger = makeLogger();
    const deps: ConfirmPaymentDependencies = {
      checkout: {
        findExpiredPendingOrderIds,
      } as unknown as CheckoutRepository,
      gateway: {} as PaymentGateway,
      clock: { now: () => new Date("2026-12-01T10:00:00.000Z") },
      logger,
    };

    const handle = startOrderExpirySweep(deps, EXPIRY_SWEEP_INTERVAL_MS);

    // First tick fires at 60s and stays in flight
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(1);

    // Next interval fires while first tick is still in flight -> skipped
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(1);

    // Finish first tick so the next interval runs and logs its error without crashing
    const release = releaseFirstTick as (() => void) | null;
    if (release) {
      release();
    }
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(2);
    expect(logger.errors).toEqual([
      {
        event: "checkout.expiry_sweep_tick_failed",
        fields: { error: "db connection lost" },
      },
    ]);

    // Subsequent tick recovers and stop() halts further ticks
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(3);

    await handle.stop();
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS * 3);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(3);
  });

  it("waits for an active blocked tick to finish when stop() is called and prevents further ticks", async () => {
    let releaseBlockedTick: (() => void) | null = null;
    let tickFinished = false;

    const findExpiredPendingOrderIds = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          releaseBlockedTick = () => {
            tickFinished = true;
            resolve([]);
          };
        }),
    );

    const logger = makeLogger();
    const deps: ConfirmPaymentDependencies = {
      checkout: {
        findExpiredPendingOrderIds,
      } as unknown as CheckoutRepository,
      gateway: {} as PaymentGateway,
      clock: { now: () => new Date("2026-12-01T10:00:00.000Z") },
      logger,
    };

    const handle = startOrderExpirySweep(deps, EXPIRY_SWEEP_INTERVAL_MS);

    // Start one tick and leave it blocked in flight
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(1);
    expect(tickFinished).toBe(false);

    // stop() must wait for the blocked tick rather than resolving immediately
    let stopResolved = false;
    const stopPromise = handle.stop().then(() => {
      stopResolved = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    // Unblock the tick and confirm stop() resolves cleanly after it completes
    const release = releaseBlockedTick as (() => void) | null;
    if (!release) {
      throw new Error("Expected blocked tick resolver");
    }
    release();
    await stopPromise;
    expect(tickFinished).toBe(true);
    expect(stopResolved).toBe(true);

    // Subsequent intervals never start another tick and repeated stop() resolves
    await vi.advanceTimersByTimeAsync(EXPIRY_SWEEP_INTERVAL_MS * 3);
    expect(findExpiredPendingOrderIds).toHaveBeenCalledTimes(1);
    await handle.stop();
  });
});
