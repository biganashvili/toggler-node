import { describe, expect, it } from "vitest";
import { eventually, fastTimings, harness, sleep, types } from "./helpers.js";

fastTimings();
const h = harness();
const flag = (value: boolean) => ({ "new-checkout": { type: "boolean", value } });
const value = async () => (await h.provider.resolveBooleanEvaluation("new-checkout", true)).value;

describe("streaming", () => {
  it("is ready from the stream's first snapshot and applies pushed changes without polling", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    expect(await value()).toBe(false);
    h.server.setFlags(flag(true));
    await eventually(() => expect(h.events).toEqual([{ type: "PROVIDER_CONFIGURATION_CHANGED", flagsChanged: ["new-checkout"] }]), 500);
    expect(await value()).toBe(true);
    expect(h.server.count("/sdk/v1/flags")).toBe(0);
  });

  it("reconnects after a drop with Last-Event-ID", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    h.server.dropStreams();
    await eventually(() => expect(h.server.count("/sdk/v1/stream")).toBe(2));
    expect(h.server.requests.map((r) => r.lastEventId)).toEqual([undefined, String(h.server.version)]);
  });

  it("polls after three failed connections, and tries the stream again later", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    h.server.stream = "refuse";
    h.server.dropStreams();
    await eventually(() => expect(h.server.count("/sdk/v1/stream")).toBe(4)); // the first, then three failures
    h.server.setFlags(flag(true));
    await eventually(() => expect(value()).resolves.toBe(true));
    expect(h.server.count("/sdk/v1/flags")).toBeGreaterThan(0);
    expect(h.logs.join("\n")).toMatch(/the stream failed 3 times in a row; polling/);
    h.server.stream = "ok";
    await eventually(() => expect(h.server.count("/sdk/v1/stream")).toBe(5), 1_000); // after streamRetry (400ms)
    const polls = h.server.count("/sdk/v1/flags");
    await sleep(100);
    expect(h.server.count("/sdk/v1/flags")).toBe(polls); // streaming again
  });

  it("reconnects when the stream goes quiet, and heartbeats keep it open", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    for (let i = 0; i < 4; i++) {
      await sleep(100);
      h.server.ping();
    }
    expect(h.server.count("/sdk/v1/stream")).toBe(1); // 400ms of heartbeats; streamIdle is 300ms
    await eventually(() => expect(h.server.count("/sdk/v1/stream")).toBe(2), 1_000);
    expect(h.logs.join("\n")).toMatch(/no event or heartbeat on the stream/);
  });

  it("reconnects after a snapshot it can't read, keeping the last one", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    h.server.send("event: snapshot\ndata: {not json\n\n");
    await eventually(() => expect(h.server.count("/sdk/v1/stream")).toBe(2));
    expect(await value()).toBe(false);
    expect(h.logs.join("\n")).toMatch(/can't be read; reconnecting/);
  });

  it("reports ERROR on a 401 and keeps the last snapshot", async () => {
    h.server.setFlags(flag(false));
    await h.make({ mode: "streaming" }).initialize();
    h.server.answer = "unauthorized";
    h.server.dropStreams();
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_ERROR"]));
    expect(await value()).toBe(false);
  });

  it("rejects initialize when no snapshot arrives within requestTimeout, then becomes READY", async () => {
    await h.server.down();
    await expect(h.make({ mode: "streaming", requestTimeout: 200 }).initialize()).rejects.toThrow();
    h.server.setFlags(flag(true));
    await h.server.up();
    await eventually(() => expect(types(h)).toEqual(["PROVIDER_READY"]));
    expect(await value()).toBe(true);
  });
});
