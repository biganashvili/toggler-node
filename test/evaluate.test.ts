import { ErrorCode, OpenFeature, StandardResolutionReasons } from "@openfeature/server-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { TogglerProvider } from "../src/index.js";
import { recordingLogger } from "./helpers.js";

const bootstrap = {
  version: 3,
  flags: {
    "new-checkout": { type: "boolean", value: true },
    banner: { type: "string", value: "Welcome" },
    "max-upload-mb": { type: "number", value: 50 },
    limits: { type: "object", value: { tiers: ["free", "pro"], max: 3 } },
  },
};

/** A provider serving the bootstrap; nothing listens at its URL. */
async function ready() {
  const p = new TogglerProvider({ baseUrl: "http://127.0.0.1:1", sdkKey: "ffs_test", bootstrap, logger: recordingLogger().logger });
  await p.initialize();
  return p;
}

afterEach(() => OpenFeature.clearProviders());

describe("evaluation", () => {
  it("serves each type with reason STATIC", async () => {
    const p = await ready();
    expect(await p.resolveBooleanEvaluation("new-checkout", false)).toEqual({ value: true, reason: "STATIC" });
    expect(await p.resolveStringEvaluation("banner", "")).toEqual({ value: "Welcome", reason: "STATIC" });
    expect(await p.resolveNumberEvaluation("max-upload-mb", 0)).toEqual({ value: 50, reason: "STATIC" });
    expect(await p.resolveObjectEvaluation("limits", {})).toEqual({ value: { tiers: ["free", "pro"], max: 3 }, reason: "STATIC" });
    await p.onClose();
  });

  it("returns a fresh copy of an object each time", async () => {
    const p = await ready();
    const first = (await p.resolveObjectEvaluation("limits", {})).value as { max: number };
    first.max = 99;
    expect((await p.resolveObjectEvaluation("limits", {})).value).toEqual({ tiers: ["free", "pro"], max: 3 });
    await p.onClose();
  });

  it("returns the code default with TYPE_MISMATCH for the wrong type", async () => {
    const p = await ready();
    for (const d of [
      await p.resolveStringEvaluation("new-checkout", "x"),
      await p.resolveNumberEvaluation("banner", 7),
      await p.resolveBooleanEvaluation("limits", false),
      await p.resolveObjectEvaluation("max-upload-mb", { a: 1 }),
    ]) {
      expect(d).toMatchObject({ reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH });
    }
    expect((await p.resolveNumberEvaluation("banner", 7)).value).toBe(7);
    await p.onClose();
  });

  it("returns the code default with FLAG_NOT_FOUND for a flag not in the snapshot", async () => {
    const p = await ready();
    // Including keys that are names on every JavaScript object.
    for (const key of ["missing", "__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(await p.resolveBooleanEvaluation(key, true)).toMatchObject({ value: true, reason: "ERROR", errorCode: ErrorCode.FLAG_NOT_FOUND });
    }
    await p.onClose();
  });

  it("returns the code default with PROVIDER_NOT_READY before any snapshot", async () => {
    const p = new TogglerProvider({ baseUrl: "http://127.0.0.1:1", sdkKey: "ffs_test", logger: recordingLogger().logger });
    expect(await p.resolveBooleanEvaluation("new-checkout", false)).toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
  });

  it("works through an OpenFeature client", async () => {
    await OpenFeature.setProviderAndWait("eval", new TogglerProvider({ baseUrl: "http://127.0.0.1:1", sdkKey: "ffs_test", bootstrap, logger: recordingLogger().logger }));
    const client = OpenFeature.getClient("eval");
    expect(await client.getBooleanValue("new-checkout", false)).toBe(true);
    expect(await client.getNumberDetails("max-upload-mb", 0)).toMatchObject({ value: 50, reason: "STATIC" });
    expect(await client.getStringDetails("missing", "fallback")).toMatchObject({ value: "fallback", reason: "ERROR", errorCode: "FLAG_NOT_FOUND" });
    expect(await client.getStringDetails("new-checkout", "fallback")).toMatchObject({ value: "fallback", errorCode: "TYPE_MISMATCH" });
  });
});
