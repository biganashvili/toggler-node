import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eventually, fastTimings, harness, sleep, types } from "./helpers.js";

fastTimings();
const h = harness();
const on = { "new-checkout": { type: "boolean", value: true } };
const value = async (key = "new-checkout") => (await h.provider.resolveBooleanEvaluation(key, false)).value;

describe("init", () => {
  it("is ready once the first snapshot arrives", async () => {
    h.server.setFlags(on);
    await h.make().initialize();
    expect(await value()).toBe(true);
    expect(h.events).toEqual([]); // OpenFeature reports READY from initialize()'s result
  });

  it("rejects when the server is away, then becomes READY by itself", async () => {
    await h.server.down();
    const p = h.make();
    await expect(p.initialize()).rejects.toThrow();
    expect((await p.resolveBooleanEvaluation("new-checkout", false)).errorCode).toBe("PROVIDER_NOT_READY");
    h.server.setFlags(on);
    await h.server.up();
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_READY"]));
    expect(await value()).toBe(true);
  });

  it("gives up waiting after requestTimeout when the server hangs", async () => {
    h.server.answer = "hang";
    const started = Date.now();
    await expect(h.make({ requestTimeout: 200 }).initialize()).rejects.toThrow(/timed out|request timeout/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("is ready at once from a bootstrap object, with no server", async () => {
    await h.server.down();
    await h.make({ bootstrap: { version: 1, flags: on } }).initialize();
    expect(await value()).toBe(true);
  });

  it("is ready at once from a bootstrap file, with no server", async () => {
    await h.server.down();
    const file = join(await mkdtemp(join(tmpdir(), "toggler-test-")), "flags.json");
    await writeFile(file, JSON.stringify({ version: 1, flags: on }));
    await h.make({ bootstrap: file }).initialize();
    expect(await value()).toBe(true);
  });

  it("logs and ignores a bootstrap it can't use", async () => {
    await h.server.down();
    await expect(h.make({ bootstrap: "/no/such/file.json" }).initialize()).rejects.toThrow();
    expect(h.logs.join("\n")).toMatch(/can't use the bootstrap \/no\/such\/file.json; starting without it/);
    await expect(h.make({ bootstrap: { flags: "nope" } as never }).initialize()).rejects.toThrow();
    expect(h.logs.join("\n")).toMatch(/can't use the bootstrap; starting without it: reading snapshot/);
  });

  it("stops waiting when shut down during initialize", async () => {
    h.server.answer = "hang";
    const p = h.make({ requestTimeout: 10_000 });
    const init = p.initialize();
    await sleep(20);
    await p.onClose();
    await expect(init).rejects.toThrow(/shut down/);
  });
});

describe("polling", () => {
  it("sends If-None-Match and does nothing on 304", async () => {
    h.server.setFlags(on);
    await h.make().initialize();
    await eventually(() => expect(h.server.count("/sdk/v1/flags")).toBeGreaterThanOrEqual(4));
    const [first, ...rest] = h.server.requests;
    expect(first!.ifNoneMatch).toBeUndefined();
    expect(rest.every((r) => r.ifNoneMatch === `"${h.server.version}"`)).toBe(true);
    expect(h.events).toEqual([]);
  });

  it("names the flags a new snapshot added, changed or removed", async () => {
    h.server.setFlags({ ...on, banner: { type: "string", value: "Hi" }, old: { type: "number", value: 1 } });
    await h.make().initialize();
    h.server.setFlags({ "new-checkout": { type: "boolean", value: false }, banner: { type: "string", value: "Hi" }, added: { type: "number", value: 2 } });
    await eventually(() => expect(h.events).toEqual([{ type: "PROVIDER_CONFIGURATION_CHANGED", flagsChanged: ["added", "new-checkout", "old"] }]));
    expect(await value()).toBe(false);
    expect((await h.provider.resolveNumberEvaluation("old", 0)).errorCode).toBe("FLAG_NOT_FOUND");
  });

  it("keeps the last snapshot while the server is away, goes STALE, and recovers", async () => {
    h.server.setFlags(on);
    await h.make({ staleAfter: 200 }).initialize();
    await h.server.down();
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_STALE"]));
    expect(await value()).toBe(true);
    await h.server.up();
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_STALE", "PROVIDER_READY"]));
  });

  it("keeps retrying while the server is away, logging why", async () => {
    h.server.setFlags(on);
    await h.make().initialize();
    await h.server.down();
    await sleep(300);
    const before = h.server.count("/sdk/v1/flags");
    await h.server.up();
    await sleep(100);
    // Retries are at most maxBackoff (40ms) apart.
    expect(h.server.count("/sdk/v1/flags") - before).toBeGreaterThanOrEqual(1);
    expect(h.logs.some((l) => l.includes("keeping the last snapshot") && l.includes("ECONNREFUSED"))).toBe(true);
  });

  it("reports ERROR on a 401, keeps the last snapshot, and retries slowly", async () => {
    h.server.setFlags(on);
    await h.make().initialize();
    h.server.answer = "unauthorized";
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_ERROR"]));
    expect(await value()).toBe(true);
    const at = h.server.count("/sdk/v1/flags");
    await sleep(80);
    expect(h.server.count("/sdk/v1/flags")).toBe(at); // rejectedRetry (150ms), not pollInterval (20ms)
    expect(h.logs.join("\n")).toMatch(/error toggler: fetching flags: the SDK key was rejected \(401\); check the SDK key/);
    h.server.answer = "ok";
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_ERROR", "PROVIDER_READY"]));
  });

  it("stops polling at shutdown", async () => {
    h.server.setFlags(on);
    await h.make().initialize();
    await h.provider.onClose();
    const at = h.server.count("/sdk/v1/flags");
    await sleep(100);
    expect(h.server.count("/sdk/v1/flags")).toBe(at);
  });
});
