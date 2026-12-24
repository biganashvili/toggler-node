import type { Logger } from "@openfeature/server-sdk";
import type { SnapshotDocument } from "./snapshot.js";
import { timings } from "./timings.js";
import { defaultLogger } from "./log.js";

/** A duration: milliseconds, or a string such as "30s", "500ms", "5m" or "1m30s". */
export type Duration = number | string;

/**
 * How the provider learns about changes: `polling` fetches the snapshot every
 * `pollInterval`; `streaming` keeps a server-sent event stream open, so
 * changes arrive within seconds, and polls while the stream keeps failing.
 */
export type Mode = "polling" | "streaming";

/** Configures a TogglerProvider (SPEC §7.1). */
export interface TogglerOptions {
  /** Where Toggler is, such as `https://flags.example.com`. */
  baseUrl: string;
  /** The environment's SDK key (`ffs_...`). */
  sdkKey: string;
  /** Default `polling`. */
  mode?: Mode;
  /** How often to poll. Default 30s, at least 5s. */
  pollInterval?: Duration;
  /**
   * Flags to serve until the first fetch succeeds, so the provider is ready
   * at once even with no server: a snapshot in the GET /sdk/v1/flags format,
   * or the path of a JSON file holding one. A bootstrap that can't be read
   * is logged and ignored.
   */
  bootstrap?: SnapshotDocument | string;
  /** Report how often each flag is evaluated. Default true. */
  usageReporting?: boolean;
  /** How long one request may take. Default 10s. */
  requestTimeout?: Duration;
  /** How long without a successful fetch before PROVIDER_STALE. Default 5m. */
  staleAfter?: Duration;
  /**
   * Where the provider logs. By default warnings and errors go to stderr,
   * and the rest only with `NODE_DEBUG=toggler`. Never to stdout.
   */
  logger?: Logger;
  /** The fetch implementation. Default the global fetch. */
  fetch?: typeof fetch;
}

/** Options with every default filled in and every duration in milliseconds. */
export interface Config {
  baseUrl: string;
  sdkKey: string;
  mode: Mode;
  pollInterval: number;
  bootstrap: SnapshotDocument | string | undefined;
  usageReporting: boolean;
  requestTimeout: number;
  staleAfter: number;
  logger: Logger;
  fetch: typeof fetch;
}

const units: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** Reads a duration as milliseconds. It throws if it isn't one. */
export function parseDuration(d: Duration, name: string): number {
  if (typeof d === "number") {
    if (Number.isFinite(d) && d >= 0) return d;
  } else if (typeof d === "string" && /^(\d+(\.\d+)?(ms|s|m|h))+$/.test(d)) {
    let ms = 0;
    for (const [, n, , unit] of d.matchAll(/(\d+(\.\d+)?)(ms|s|m|h)/g)) ms += Number(n) * units[unit!]!;
    return ms;
  }
  throw new TypeError(`toggler: ${name} must be milliseconds or a duration such as "30s", not ${JSON.stringify(d)}`);
}

export function resolveOptions(o: TogglerOptions): Config {
  if (!o || !o.baseUrl || !o.sdkKey) throw new TypeError("toggler: baseUrl and sdkKey are required");
  const mode = o.mode ?? "polling";
  if (mode !== "polling" && mode !== "streaming") {
    throw new TypeError(`toggler: mode must be "polling" or "streaming", not ${JSON.stringify(mode)}`);
  }
  const logger = o.logger ?? defaultLogger;
  const positive = (d: Duration | undefined, name: string, def: number) => {
    const ms = d === undefined ? def : parseDuration(d, name);
    return ms === 0 ? def : ms;
  };
  let pollInterval = positive(o.pollInterval, "pollInterval", 30_000);
  if (pollInterval < timings.minPollInterval) {
    logger.warn(`toggler: pollInterval ${pollInterval}ms is below the minimum; using ${timings.minPollInterval}ms`);
    pollInterval = timings.minPollInterval;
  }
  const f = o.fetch ?? globalThis.fetch;
  if (typeof f !== "function") throw new TypeError("toggler: no fetch: use Node 20 or later, or pass one");
  return {
    baseUrl: o.baseUrl.replace(/\/+$/, ""),
    sdkKey: o.sdkKey,
    mode,
    pollInterval,
    bootstrap: o.bootstrap,
    usageReporting: o.usageReporting ?? true,
    requestTimeout: positive(o.requestTimeout, "requestTimeout", 10_000),
    staleAfter: positive(o.staleAfter, "staleAfter", 5 * 60_000),
    logger,
    fetch: f,
  };
}
