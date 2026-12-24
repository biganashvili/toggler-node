import type { Config } from "./options.js";
import { reason } from "./log.js";
import { parseSnapshotText, type Snapshot } from "./snapshot.js";
import { maxSnapshotBytes } from "./timings.js";

export interface FetchResult {
  snap?: Snapshot; // missing when not modified or failed
  unauthorized?: boolean;
  error?: Error;
}

export interface Stream extends FetchResult {
  body?: ReadableStream<Uint8Array>; // missing when it couldn't be opened
  close(): void;
}

/** The POST /sdk/v1/usage body (SPEC §4.3). */
export interface UsageReport {
  window_start: string;
  window_end: string;
  flags: Record<string, number>;
}

export class KeyRejectedError extends Error {
  constructor(what: string) {
    super(`${what}: the SDK key was rejected (401)`);
  }
}

/** Talks to the SDK endpoints (SPEC §4.1–4.3). */
export class SdkClient {
  constructor(private readonly cfg: Config) {}

  /** GET /sdk/v1/flags, sending etag as If-None-Match if there is one. */
  async fetchFlags(etag: string, signal: AbortSignal): Promise<FetchResult> {
    const what = "fetching flags";
    const timeout = AbortSignal.timeout(this.cfg.requestTimeout);
    try {
      const res = await this.get("/sdk/v1/flags", AbortSignal.any([signal, timeout]), "If-None-Match", etag);
      const failed = await check(res, what);
      if (failed) return failed;
      if (res.status === 304) {
        await res.body?.cancel();
        return {};
      }
      const text = await readLimited(res);
      return { snap: parseSnapshotText(text, res.headers.get("ETag") ?? "") };
    } catch (e) {
      return { error: new Error(`${what}: ${timeout.aborted ? "timed out" : reason(e)}`) };
    }
  }

  /**
   * Opens GET /sdk/v1/stream, resuming after lastId if there is one. The
   * request timeout covers only the wait for the response headers; the
   * stream lasts until close() or signal ends.
   */
  async openStream(lastId: string, signal: AbortSignal): Promise<Stream> {
    const what = "opening the stream";
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const close = () => {
      signal.removeEventListener("abort", onAbort);
      ctl.abort();
    };
    let timedOut = false;
    const headers = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, this.cfg.requestTimeout);
    try {
      const res = await this.get("/sdk/v1/stream", ctl.signal, "Last-Event-ID", lastId, "text/event-stream");
      const failed = (await check(res, what)) ?? (res.body ? undefined : { error: new Error(`${what}: no body`) });
      if (failed) {
        close();
        return { ...failed, close };
      }
      return { body: res.body!, close };
    } catch (e) {
      close();
      return { error: new Error(`${what}: ${timedOut ? "timed out" : reason(e)}`), close };
    } finally {
      clearTimeout(headers);
      if (signal.aborted) close();
    }
  }

  /** POST /sdk/v1/usage. It throws if the report isn't accepted. */
  async report(report: UsageReport): Promise<void> {
    const what = "reporting usage";
    let res: Response;
    try {
      res = await this.cfg.fetch(this.cfg.baseUrl + "/sdk/v1/usage", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.cfg.sdkKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(this.cfg.requestTimeout),
      });
    } catch (e) {
      throw new Error(`${what}: ${reason(e)}`);
    }
    await res.body?.cancel();
    if (res.status === 401) throw new KeyRejectedError(what);
    if (res.status < 200 || res.status > 299) throw new Error(`${what}: unexpected status ${res.status}`);
  }

  private get(path: string, signal: AbortSignal, header: string, value: string, accept = "application/json") {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.cfg.sdkKey}`, Accept: accept };
    if (value) headers[header] = value;
    return this.cfg.fetch(this.cfg.baseUrl + path, { headers, signal });
  }
}

/** The failure a response is, or undefined for 200 or 304. */
async function check(res: Response, what: string): Promise<FetchResult | undefined> {
  if (res.status === 200 || res.status === 304) return undefined;
  await res.body?.cancel().catch(() => {});
  if (res.status === 401) return { unauthorized: true, error: new KeyRejectedError(what) };
  return { error: new Error(`${what}: unexpected status ${res.status}`) };
}

/** Reads a body as text, failing if it is larger than a snapshot may be. */
async function readLimited(res: Response): Promise<string> {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    // Throwing ends the iteration, which cancels the body.
    if (size > maxSnapshotBytes) throw new Error("the snapshot is too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
