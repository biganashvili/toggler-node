import { describe, expect, it } from "vitest";
import { TogglerProvider } from "../src/index.js";
import { parseDuration } from "../src/options.js";
import { recordingLogger } from "./helpers.js";

describe("options", () => {
  it("reads durations as milliseconds or strings", () => {
    expect(parseDuration(1500, "x")).toBe(1500);
    expect(parseDuration("5s", "x")).toBe(5_000);
    expect(parseDuration("250ms", "x")).toBe(250);
    expect(parseDuration("1m30s", "x")).toBe(90_000);
    expect(parseDuration("1.5h", "x")).toBe(5_400_000);
    for (const bad of ["5", "five seconds", "-1s", "", -1, NaN]) expect(() => parseDuration(bad, "x")).toThrow(/x must be/);
  });

  it("requires baseUrl and sdkKey, and a known mode", () => {
    expect(() => new TogglerProvider({ baseUrl: "", sdkKey: "k" })).toThrow(/required/);
    expect(() => new TogglerProvider({ baseUrl: "http://x", sdkKey: "" })).toThrow(/required/);
    expect(() => new TogglerProvider({ baseUrl: "http://x", sdkKey: "k", mode: "push" as never })).toThrow(/mode/);
    expect(() => new TogglerProvider({ baseUrl: "http://x", sdkKey: "k", staleAfter: "soon" })).toThrow(/staleAfter/);
  });

  it("raises a poll interval below 5s to 5s, with a warning", () => {
    const { logger, lines } = recordingLogger();
    new TogglerProvider({ baseUrl: "http://x", sdkKey: "k", pollInterval: "1s", logger });
    expect(lines).toEqual(["warn toggler: pollInterval 1000ms is below the minimum; using 5000ms"]);
  });
});
