/**
 * Restart policy for the companion process.
 *
 * A companion that keeps crashing must not be respawned forever: after
 * `maxFailures` consecutive failures the policy gives up so the caller can tell
 * the user instead of spinning. A successful start resets the counter.
 */

/**
 * @param options.maxFailures - Consecutive failures tolerated before giving up.
 * @param options.baseDelay - First retry delay in milliseconds.
 * @param options.maxDelay - Upper bound for the exponential backoff.
 * @returns Policy with `nextDelay()` returning null once it gives up.
 */
export function createRestartPolicy({ maxFailures = 5, baseDelay = 1000, maxDelay = 15000 } = {}) {
  if (!Number.isInteger(maxFailures) || maxFailures < 1) {
    throw new RangeError('createRestartPolicy: maxFailures must be a positive integer');
  }
  let failures = 0;

  return {
    /** @returns The current consecutive failure count. */
    get failures() {
      return failures;
    },
    /** @returns The failure budget this policy was created with. */
    get maxFailures() {
      return maxFailures;
    },
    /** Forget previous failures because the companion started successfully. */
    reset() {
      failures = 0;
    },
    /**
     * Account for one failure and compute the next retry delay.
     * @returns Delay in milliseconds, or null when the budget is exhausted.
     */
    nextDelay() {
      failures += 1;
      if (failures > maxFailures) return null;
      return Math.min(baseDelay * 2 ** (failures - 1), maxDelay);
    },
  };
}
