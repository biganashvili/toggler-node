import type { UsageReport } from "./client.js";
import { maxUsageKeys } from "./timings.js";

/**
 * Counts evaluations per flag key for the current window (SPEC §7.2.7). A
 * failed report drops its window: counts are never retried and never pile
 * up, so a server that is away costs no memory.
 */
export class Usage {
  private counts = new Map<string, number>();
  private start = new Date();

  /** Adds one evaluation of key. Once the window holds maxUsageKeys keys, other keys go uncounted. */
  count(key: string): void {
    const n = this.counts.get(key);
    if (n !== undefined) this.counts.set(key, n + 1);
    else if (this.counts.size < maxUsageKeys) this.counts.set(key, 1);
  }

  /** Ends the window at now and starts the next. It returns undefined if nothing was counted. */
  take(now: Date): UsageReport | undefined {
    const { start, counts } = this;
    this.start = now;
    if (counts.size === 0) return undefined;
    this.counts = new Map();
    return { window_start: start.toISOString(), window_end: now.toISOString(), flags: Object.fromEntries(counts) };
  }
}
