import { describe, expect, it } from "vitest";
import { timings } from "../src/timings.js";
import { eventually, fastTimings, harness, sleep } from "./helpers.js";

fastTimings();
const h = harness();
const flags = { a: { type: "boolean", value: true }, b: { type: "number", value: 1 } };

async function evaluate(...keys: string[]) {
  for (const k of keys) await h.provider.resolveBooleanEvaluation(k, false);
}

describe("usage reporting", () => {
  it("reports counts per flag, and flushes at shutdown", async () => {
    h.server.setFlags(flags);
    await h.make().initialize();
    await evaluate("a", "a", "b", "missing"); // b mismatches, but is counted; missing isn't
    await h.provider.onClose();
    expect(h.server.usage).toHaveLength(1);
    const [r] = h.server.usage;
    expect(r!.flags).toEqual({ a: 2, b: 1 });
    expect(Date.parse(r!.window_start)).toBeLessThanOrEqual(Date.parse(r!.window_end));
  });

  it("reports every interval, one window at a time", async () => {
    timings.usageInterval = 100;
    h.server.setFlags(flags);
    await h.make().initialize();
    await evaluate("a");
    await eventually(() => expect(h.server.usage).toHaveLength(1));
    await evaluate("b", "b");
    await eventually(() => expect(h.server.usage).toHaveLength(2));
    expect(h.server.usage.map((r) => r.flags)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(h.server.usage[1]!.window_start).toBe(h.server.usage[0]!.window_end);
  });

  it("drops a window whose report fails", async () => {
    timings.usageInterval = 100;
    h.server.setFlags(flags);
    await h.make().initialize();
    h.server.usageStatus = 500;
    await evaluate("a", "a");
    await sleep(150);
    h.server.usageStatus = 202;
    await evaluate("b");
    await h.provider.onClose();
    expect(h.server.usage.map((r) => r.flags)).toEqual([{ b: 1 }]);
    expect(h.logs.join("\n")).toMatch(/can't report usage; dropping this window's counts/);
  });

  it("sends nothing when switched off", async () => {
    h.server.setFlags(flags);
    await h.make({ usageReporting: false }).initialize();
    await evaluate("a", "b");
    await h.provider.onClose();
    expect(h.server.count("/sdk/v1/usage")).toBe(0);
  });
});
