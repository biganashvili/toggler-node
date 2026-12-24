/** A snapshot document, as GET /sdk/v1/flags serves it (SPEC §4.1). */
export interface SnapshotDocument {
  version?: number;
  flags: Record<string, { type: string; value: unknown }>;
}

export interface Flag {
  type: string; // boolean, string, number or object
  value: unknown;
}

/** One version of an environment's flags. Never changed once built. */
export interface Snapshot {
  etag: string;
  version: number; // the server's version, also the stream's event id
  flags: Map<string, Flag>;
}

/** Reads a snapshot document. It throws if it isn't one. */
export function parseSnapshot(doc: unknown, etag = ""): Snapshot {
  if (!isRecord(doc) || !isRecord(doc.flags)) throw new Error("reading snapshot: no flags object");
  const version = doc.version ?? 0;
  if (typeof version !== "number") throw new Error("reading snapshot: version is not a number");
  const flags = new Map<string, Flag>();
  for (const [key, f] of Object.entries(doc.flags)) {
    if (!isRecord(f) || typeof f.type !== "string" || !("value" in f)) {
      throw new Error(`reading snapshot: flag ${JSON.stringify(key)} needs a type and a value`);
    }
    flags.set(key, { type: f.type, value: f.value });
  }
  return { etag, version, flags };
}

export function parseSnapshotText(text: string, etag = ""): Snapshot {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`reading snapshot: ${e instanceof Error ? e.message : e}`);
  }
  return parseSnapshot(doc, etag);
}

/** The flags added, removed or changed (type or value) between two snapshots, sorted. */
export function changedKeys(old: Snapshot, next: Snapshot): string[] {
  const keys: string[] = [];
  for (const [key, f] of next.flags) {
    const o = old.flags.get(key);
    if (!o || o.type !== f.type || !deepEqual(o.value, f.value)) keys.push(key);
  }
  for (const key of old.flags.keys()) if (!next.flags.has(key)) keys.push(key);
  return keys.sort();
}

/** Compares two JSON values. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isRecord(a) && isRecord(b) && !Array.isArray(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
