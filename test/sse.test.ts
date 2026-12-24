import { describe, expect, it } from "vitest";
import { backoff } from "../src/loop.js";
import { readEvents } from "../src/sse.js";
import { timings } from "../src/timings.js";
import { Usage } from "../src/usage.js";

function body(...chunks: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function all(b: ReadableStream<Uint8Array>) {
  const out = [];
  for await (const e of readEvents(b)) out.push(e);
  return out;
}

describe("server-sent events", () => {
  it("parses events, heartbeats and multi-line data across chunk boundaries", async () => {
    expect(await all(body("event: snap", "shot\nid: 4\ndata: {\"a\":\r\ndata: 1}\r\n\r\n: ping\n\nda", "ta:x\n\n"))).toEqual([
      { ping: false, type: "snapshot", data: '{"a":\n1}' },
      { ping: true },
      { ping: false, type: "", data: "x" },
    ]);
  });

  it("ignores an unfinished event at the end", async () => {
    expect(await all(body("event: snapshot\ndata: {}\n"))).toEqual([]);
  });
});

describe("backoff", () => {
  it("doubles from 1–2s up to 30–60s", () => {
    const ranges = [1, 2, 3, 6, 7, 8, 50].map((n) => {
      const xs = Array.from({ length: 200 }, () => backoff(n));
      return [Math.min(...xs), Math.max(...xs)];
    });
    const expected = [[1, 2], [2, 4], [4, 8], [30, 60], [30, 60], [30, 60], [30, 60]];
    ranges.forEach(([lo, hi], i) => {
      expect(lo).toBeGreaterThanOrEqual(expected[i]![0]! * 1000);
      expect(hi).toBeLessThanOrEqual(expected[i]![1]! * 1000);
    });
    expect(timings.maxBackoff).toBe(60_000);
  });
});

describe("usage counts", () => {
  it("counts per key in windows", () => {
    const u = new Usage();
    u.count("a");
    u.count("a");
    u.count("b");
    const end = new Date(Date.now() + 1000);
    const r = u.take(end)!;
    expect(r.flags).toEqual({ a: 2, b: 1 });
    expect(r.window_end).toBe(end.toISOString());
    expect(Date.parse(r.window_start)).toBeLessThan(end.getTime());
    expect(u.take(new Date())).toBeUndefined(); // the next window starts empty
  });

  it("counts at most 10,000 keys a window, and keeps counting those", () => {
    const u = new Usage();
    for (let i = 0; i < 10_500; i++) u.count(`flag-${i}`);
    u.count("flag-0");
    const flags = u.take(new Date())!.flags;
    expect(Object.keys(flags)).toHaveLength(10_000);
    expect(flags["flag-0"]).toBe(2);
    expect(flags["flag-10000"]).toBeUndefined();
  });
});
