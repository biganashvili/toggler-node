import { ProviderEvents, type Logger } from "@openfeature/server-sdk";
import type { SdkClient, Stream } from "./client.js";
import { reason } from "./log.js";
import type { Config } from "./options.js";
import { changedKeys, parseSnapshotText, type Snapshot } from "./snapshot.js";
import { readEvents, snapshotEvent } from "./sse.js";
import { timings } from "./timings.js";

/** What the provider's events have reported so far. */
export enum Status {
  NoSnapshot,
  Serving, // READY
  Stale, // no successful fetch for staleAfter
  KeyRejected, // the server answered 401
}

export interface LoopDeps {
  client: SdkClient;
  cfg: Config;
  log: Logger;
  current(): Snapshot | undefined;
  replace(next: Snapshot): Snapshot | undefined; // returns the old one
  emit(event: ProviderEvents, details?: { message?: string; flagsChanged?: string[] }): void;
  signal: AbortSignal; // ends at shutdown
}

/**
 * Keeps the snapshot up to date (SPEC §7.2.3–7.2.8). One loop runs per
 * provider; JavaScript runs it on one thread, so its fields need no locks.
 */
export class Loop {
  status = Status.NoSnapshot;
  private failures = 0; // failed fetches in a row
  private rejected = false; // the last fetch or connection got a 401
  private streamFailures = 0; // failed stream connections in a row
  private streamed = false; // a stream has been open, so the next one resumes
  private staleTimer: NodeJS.Timeout | undefined;
  /**
   * Settles initialize() with the outcome of the first attempt, once. Until
   * then initialize()'s result reports READY or ERROR, so no event does.
   */
  private first: ((err?: Error) => void) | undefined;

  constructor(private readonly d: LoopDeps) {}

  /** Makes initialize() wait for the first attempt; settle gets its outcome. */
  awaitFirst(settle: (err?: Error) => void): void {
    this.first = settle;
  }

  /** Settles initialize(), if it still waits, with err or success. */
  reportFirst(err?: Error): void {
    const settle = this.first;
    this.first = undefined;
    settle?.(err);
  }

  async run(): Promise<void> {
    this.resetStale();
    try {
      if (this.d.cfg.mode === "streaming") await this.runStreaming();
      else await this.runPolling();
    } finally {
      clearTimeout(this.staleTimer);
    }
  }

  private get stopped() {
    return this.d.signal.aborted;
  }

  private async runPolling() {
    while (!this.stopped) {
      this.reportFirst(await this.fetch());
      if (!(await this.sleep(this.delay(this.failures, this.d.cfg.pollInterval)))) return;
    }
  }

  private async runStreaming() {
    while (!this.stopped) {
      if (this.streamFailures >= timings.maxStreamFailures) {
        this.d.log.warn(
          `toggler: the stream failed ${this.streamFailures} times in a row; polling, and trying the stream again in ${timings.streamRetry}ms`,
        );
        if (!(await this.pollFor(timings.streamRetry))) return;
      }
      this.reportFirst(await this.stream());
      if (!(await this.sleep(this.reconnectDelay()))) return;
    }
  }

  /** Polls until ms have passed. It returns false if the provider stopped. */
  private async pollFor(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      this.reportFirst(await this.fetch());
      const rest = deadline - Date.now();
      if (rest <= 0) return !this.stopped;
      if (!(await this.sleep(Math.min(this.delay(this.failures, this.d.cfg.pollInterval), rest)))) return false;
    }
  }

  /** Waits ms. It returns false if the provider stopped meanwhile. */
  private sleep(ms: number): Promise<boolean> {
    const { signal } = this.d;
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve(!signal.aborted);
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** Fetches the snapshot once and acts on the outcome. */
  private async fetch(): Promise<Error | undefined> {
    const res = await this.d.client.fetchFlags(this.d.current()?.etag ?? "", this.d.signal);
    if (this.stopped) return new Error("the provider was shut down");
    if (res.unauthorized) this.reject(res.error!);
    else if (res.error) this.failures = this.fail(this.failures, res.error);
    else this.succeed(res.snap);
    return res.error;
  }

  /**
   * Opens the stream once and serves its events until it ends, goes quiet
   * for streamIdle, or the provider stops. It returns why no snapshot
   * arrived, if none did, for initialize().
   */
  private async stream(): Promise<Error | undefined> {
    const conn = await this.connect();
    if (!conn.body) return conn.error;
    let quiet = false;
    let idle: NodeJS.Timeout | undefined;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        quiet = true;
        conn.close();
      }, timings.streamIdle);
      idle.unref();
    };
    resetIdle();
    try {
      for await (const ev of readEvents(conn.body)) {
        resetIdle();
        if (ev.ping) {
          this.succeed();
        } else if (ev.type === snapshotEvent) {
          let snap: Snapshot;
          try {
            snap = parseSnapshotText(ev.data);
          } catch (e) {
            this.d.log.error(`toggler: the stream sent a snapshot that can't be read; reconnecting: ${reason(e)}`);
            return e as Error;
          }
          this.succeed(snap);
          this.reportFirst();
        }
      }
      if (this.stopped) return new Error("the provider was shut down");
      this.d.log.info("toggler: the stream ended; reconnecting");
      return new Error("the stream ended");
    } catch (e) {
      if (this.stopped) return new Error("the provider was shut down");
      if (quiet) {
        this.d.log.warn(`toggler: no event or heartbeat on the stream for ${timings.streamIdle}ms; reconnecting`);
        return new Error("the stream went quiet");
      }
      this.d.log.info(`toggler: the stream broke; reconnecting: ${reason(e)}`);
      return new Error(`the stream broke: ${reason(e)}`);
    } finally {
      clearTimeout(idle);
      conn.close();
    }
  }

  /**
   * Opens the stream, resuming after the current snapshot's version if a
   * stream has been open before.
   */
  private async connect(): Promise<Stream> {
    const cur = this.d.current();
    const lastId = this.streamed && cur ? String(cur.version) : "";
    const conn = await this.d.client.openStream(lastId, this.d.signal);
    if (this.stopped) {
      conn.close();
      return { error: new Error("the provider was shut down"), close: conn.close };
    }
    if (conn.unauthorized) this.reject(conn.error!);
    else if (conn.error) this.streamFailures = this.fail(this.streamFailures, conn.error);
    else {
      this.streamed = true;
      this.streamFailures = 0;
      this.succeed(); // the server is there and accepts the key
    }
    return conn;
  }

  /**
   * Records a successful contact with the server: a fetch, a stream
   * connection or a stream event. It serves the new snapshot, if any, and
   * reports READY if that is news.
   */
  private succeed(next?: Snapshot) {
    this.failures = 0;
    this.rejected = false;
    this.resetStale();
    if (next) this.replace(next);
    if (this.status !== Status.Serving && this.d.current()) {
      this.status = Status.Serving;
      if (!this.first) this.emit(ProviderEvents.Ready);
    }
  }

  /** Counts a failed fetch or connection, for backoff, and keeps the last snapshot. */
  private fail(failures: number, err: Error): number {
    this.rejected = false;
    if (this.d.current()) this.d.log.warn(`toggler: contacting the server failed; keeping the last snapshot: ${err.message}`);
    else this.d.log.warn(`toggler: no snapshot yet; retrying in the background: ${err.message}`);
    return failures + 1;
  }

  /** Handles a 401: log it, report ERROR once, keep the last snapshot, retry every rejectedRetry. */
  private reject(err: Error) {
    this.rejected = true;
    this.d.log.error(`toggler: ${err.message}; check the SDK key. Retrying in ${timings.rejectedRetry}ms`);
    if (this.status !== Status.KeyRejected) {
      this.status = Status.KeyRejected;
      if (!this.first) this.emit(ProviderEvents.Error, { message: err.message });
    }
  }

  private resetStale() {
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => this.goStale(), this.d.cfg.staleAfter);
    this.staleTimer.unref();
  }

  /** Reports STALE when nothing has come from the server for staleAfter while serving (SPEC §7.2.5). */
  private goStale() {
    if (this.status !== Status.Serving || this.stopped) return;
    this.status = Status.Stale;
    this.d.log.warn(`toggler: nothing from the server for ${this.d.cfg.staleAfter}ms; serving the last snapshot`);
    this.emit(ProviderEvents.Stale);
  }

  /** How long to wait before the next attempt: rejectedRetry after a 401, healthy when all is well, backoff after failures. */
  private delay(failures: number, healthy: number): number {
    if (this.rejected) return timings.rejectedRetry;
    if (failures === 0) return healthy;
    return backoff(failures);
  }

  /**
   * How long to wait before the next stream connection: none once falling
   * back, as runStreaming polls instead, and otherwise backoff even after a
   * clean end, so a server that keeps dropping streams isn't hammered.
   */
  private reconnectDelay(): number {
    if (this.streamFailures >= timings.maxStreamFailures) return 0;
    return this.delay(this.streamFailures + 1, 0);
  }

  /** Serves a new snapshot, and names the flags it changed, if any. */
  private replace(next: Snapshot) {
    const old = this.d.replace(next);
    if (!old) return; // the first snapshot makes the provider READY; it is no change
    const keys = changedKeys(old, next);
    if (keys.length > 0) this.emit(ProviderEvents.ConfigurationChanged, { flagsChanged: keys });
  }

  private emit(event: ProviderEvents, details?: { message?: string; flagsChanged?: string[] }) {
    if (!this.stopped) this.d.emit(event, details);
  }
}

/** Exponential backoff with jitter, between minBackoff and maxBackoff: 1–2s after one failure, 2–4s after two, up to 30–60s. */
export function backoff(failures: number): number {
  const { minBackoff, maxBackoff } = timings;
  const ceiling = failures < 8 ? Math.min(maxBackoff, 2 * minBackoff * 2 ** (failures - 1)) : maxBackoff;
  return ceiling / 2 + Math.random() * (ceiling / 2);
}
