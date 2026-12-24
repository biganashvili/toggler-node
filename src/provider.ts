import { readFile } from "node:fs/promises";
import {
  ErrorCode,
  OpenFeatureEventEmitter,
  StandardResolutionReasons,
  type JsonValue,
  type Logger,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/server-sdk";
import { SdkClient } from "./client.js";
import { reason } from "./log.js";
import { Loop, Status } from "./loop.js";
import { resolveOptions, type Config, type TogglerOptions } from "./options.js";
import { parseSnapshot, parseSnapshotText, type Flag, type Snapshot } from "./snapshot.js";
import { timings } from "./timings.js";
import { Usage } from "./usage.js";

/**
 * The Toggler OpenFeature provider. It evaluates flags in-process from a
 * snapshot it keeps up to date in the background, so evaluation never does
 * I/O and never fails because the server is away (SPEC §7).
 *
 * ```ts
 * OpenFeature.setProvider(new TogglerProvider({ baseUrl, sdkKey }));
 * ```
 */
export class TogglerProvider implements Provider {
  readonly metadata = { name: "toggler" } as const;
  readonly runsOn = "server" as const;
  readonly events = new OpenFeatureEventEmitter();
  readonly hooks = [];

  private readonly cfg: Config;
  private readonly log: Logger;
  private readonly client: SdkClient;
  private readonly usage: Usage | undefined;
  private readonly stop = new AbortController();
  private snapshot: Snapshot | undefined;
  private started = false;
  private running: Promise<void>[] = [];
  private usageTimer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private closed: Promise<void> | undefined;

  /** It throws a TypeError if the options are invalid. */
  constructor(options: TogglerOptions) {
    this.cfg = resolveOptions(options);
    this.log = this.cfg.logger;
    this.client = new SdkClient(this.cfg);
    this.usage = this.cfg.usageReporting ? new Usage() : undefined;
  }

  /**
   * Loads the bootstrap, if any, which makes the provider READY at once.
   * Otherwise it waits for the first snapshot, from a fetch or the stream,
   * for at most requestTimeout. Without one it rejects, which OpenFeature
   * reports as ERROR with a PROVIDER_ERROR event, and keeps trying in the
   * background: PROVIDER_READY follows the first snapshot (SPEC §7.2.1).
   * Either way it then keeps the snapshot up to date.
   */
  async initialize(): Promise<void> {
    if (this.started || this.stop.signal.aborted) return;
    this.started = true;
    const loop = new Loop({
      client: this.client,
      cfg: this.cfg,
      log: this.log,
      current: () => this.snapshot,
      replace: (next) => {
        const old = this.snapshot;
        this.snapshot = next;
        return old;
      },
      emit: (event, details) => this.events.emit(event, details),
      signal: this.stop.signal,
    });
    let first: Promise<void> | undefined;
    const bootstrap = await this.loadBootstrap();
    if (this.stop.signal.aborted) return; // shut down meanwhile
    if (bootstrap) {
      this.snapshot = bootstrap;
      loop.status = Status.Serving;
    } else {
      first = new Promise((resolve, reject) => loop.awaitFirst((err) => (err ? reject(err) : resolve())));
    }
    this.running.push(
      loop.run().catch((e) => this.log.error(`toggler: the update loop stopped: ${reason(e)}`)),
    );
    if (this.usage) {
      this.usageTimer = setInterval(() => void this.flushUsage(), timings.usageInterval);
      this.usageTimer.unref();
    }
    if (!first) return;
    const timer = setTimeout(
      () => loop.reportFirst(new Error(`toggler: no snapshot within the request timeout (${this.cfg.requestTimeout}ms); retrying in the background`)),
      this.cfg.requestTimeout,
    );
    const onStop = () => loop.reportFirst(new Error("toggler: the provider was shut down"));
    this.stop.signal.addEventListener("abort", onStop, { once: true });
    try {
      await first;
    } finally {
      clearTimeout(timer);
      this.stop.signal.removeEventListener("abort", onStop);
    }
  }

  /** The bootstrap snapshot, or undefined if there is none or it can't be used, which is logged. */
  private async loadBootstrap(): Promise<Snapshot | undefined> {
    const b = this.cfg.bootstrap;
    if (b === undefined) return undefined;
    try {
      return typeof b === "string" ? parseSnapshotText(await readFile(b, "utf8")) : parseSnapshot(b);
    } catch (e) {
      const source = typeof b === "string" ? ` ${b}` : "";
      this.log.error(`toggler: can't use the bootstrap${source}; starting without it: ${reason(e)}`);
      return undefined;
    }
  }

  /** Stops the background work and sends the usage counted since the last report, waiting at most requestTimeout for it. */
  onClose(): Promise<void> {
    this.closed ??= (async () => {
      this.stop.abort();
      clearInterval(this.usageTimer);
      await Promise.allSettled(this.running);
      await this.flushing;
      await this.flushUsage();
    })();
    return this.closed;
  }

  /** Sends the window's counts, or drops them if that fails. */
  private flushUsage(): Promise<void> {
    const report = this.usage?.take(new Date());
    if (!report) return Promise.resolve();
    const done = this.client.report(report).catch((e) => {
      this.log.warn(`toggler: can't report usage; dropping this window's counts for ${Object.keys(report.flags).length} flags: ${reason(e)}`);
    });
    this.flushing = done;
    return done;
  }

  // Evaluation is in-process, from the current snapshot, with no I/O, and
  // never throws (SPEC §7.2.2).

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean): Promise<ResolutionDetails<boolean>> {
    return this.resolve(flagKey, defaultValue, "boolean", (v) => (typeof v === "boolean" ? { v } : undefined));
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string): Promise<ResolutionDetails<string>> {
    return this.resolve(flagKey, defaultValue, "string", (v) => (typeof v === "string" ? { v } : undefined));
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number): Promise<ResolutionDetails<number>> {
    return this.resolve(flagKey, defaultValue, "number", (v) => (typeof v === "number" ? { v } : undefined));
  }

  /** Each call returns a fresh copy, so callers may change it. */
  resolveObjectEvaluation<T extends JsonValue>(flagKey: string, defaultValue: T): Promise<ResolutionDetails<T>> {
    return this.resolve(flagKey, defaultValue, "object", (v) => (v !== undefined ? { v: structuredClone(v) as T } : undefined));
  }

  private resolve<T>(key: string, def: T, type: string, pick: (value: Flag["value"]) => { v: T } | undefined): Promise<ResolutionDetails<T>> {
    let details: ResolutionDetails<T>;
    try {
      details = this.resolveSync(key, def, type, pick);
    } catch (e) {
      details = failed(def, ErrorCode.GENERAL, reason(e));
    }
    return Promise.resolve(details);
  }

  private resolveSync<T>(key: string, def: T, type: string, pick: (value: Flag["value"]) => { v: T } | undefined): ResolutionDetails<T> {
    const snap = this.snapshot;
    if (!snap) return failed(def, ErrorCode.PROVIDER_NOT_READY, "no snapshot yet");
    const f = snap.flags.get(key);
    if (!f) return failed(def, ErrorCode.FLAG_NOT_FOUND, `flag ${key} is not in the snapshot`);
    this.usage?.count(key); // only keys in the snapshot, which the server knows
    const picked = f.type === type ? pick(f.value) : undefined;
    if (!picked) return failed(def, ErrorCode.TYPE_MISMATCH, `flag ${key} is a ${f.type}`);
    return { value: picked.v, reason: StandardResolutionReasons.STATIC };
  }
}

function failed<T>(value: T, errorCode: ErrorCode, errorMessage: string): ResolutionDetails<T> {
  return { value, reason: StandardResolutionReasons.ERROR, errorCode, errorMessage };
}
