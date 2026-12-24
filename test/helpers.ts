import { ProviderEvents, type Logger } from "@openfeature/server-sdk";
import { afterEach, beforeEach } from "vitest";
import { TogglerProvider, type TogglerOptions } from "../src/index.js";
import { timings } from "../src/timings.js";
import { FakeServer } from "./fakeserver.js";

const real = { ...timings };

/** Short timings, so the tests take milliseconds rather than minutes. */
export function fastTimings() {
  beforeEach(() => {
    Object.assign(timings, {
      minPollInterval: 20,
      minBackoff: 10,
      maxBackoff: 40,
      rejectedRetry: 150,
      streamIdle: 300,
      streamRetry: 400,
      usageInterval: 60_000,
    });
  });
  afterEach(() => void Object.assign(timings, real));
}

/** Records what a provider logs. */
export function recordingLogger() {
  const lines: string[] = [];
  const at = (level: string) => (...args: unknown[]) => void lines.push(`${level} ${args.join(" ")}`);
  const logger: Logger = { error: at("error"), warn: at("warn"), info: at("info"), debug: at("debug") };
  return { logger, lines };
}

export interface Harness {
  server: FakeServer;
  provider: TogglerProvider;
  events: { type: string; flagsChanged?: string[] }[];
  logs: string[];
  make(opts?: Partial<TogglerOptions>): TogglerProvider;
}

/** A fake server, and a provider for it whose events are recorded. Both stop after each test. */
export function harness(): Harness {
  const h = { events: [], logs: [] } as unknown as Harness;
  const providers: TogglerProvider[] = [];
  beforeEach(async () => {
    h.events.length = 0;
    h.logs.length = 0;
    h.server = await new FakeServer().start();
    h.make = (opts = {}) => {
      const { logger, lines } = recordingLogger();
      h.logs = lines;
      const p = new TogglerProvider({ baseUrl: h.server.url, sdkKey: "ffs_test", pollInterval: 20, logger, ...opts });
      for (const type of [ProviderEvents.Ready, ProviderEvents.Error, ProviderEvents.Stale, ProviderEvents.ConfigurationChanged]) {
        p.events.addHandler(type, (d) => void h.events.push({ type, flagsChanged: (d as { flagsChanged?: string[] } | undefined)?.flagsChanged }));
      }
      providers.push(p);
      h.provider = p;
      return p;
    };
  });
  afterEach(async () => {
    await Promise.all(providers.splice(0).map((p) => p.onClose()));
    await h.server.stop();
  });
  return h;
}

export const types = (h: Harness) => h.events.map((e) => e.type);

/** Retries check until it stops throwing, or rethrows after within ms. */
export async function eventually(check: () => unknown | Promise<unknown>, within = 3_000) {
  const deadline = Date.now() + within;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (Date.now() > deadline) throw e;
      await sleep(10);
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
