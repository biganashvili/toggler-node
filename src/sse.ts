import { maxSnapshotBytes } from "./timings.js";

/** The type of the events that carry a snapshot (SPEC §4.2). Their id is its version. */
export const snapshotEvent = "snapshot";

/** One server-sent event, or a heartbeat comment (SPEC §4.2). */
export type SseEvent = { ping: true } | { ping: false; type: string; data: string };

/** Parses server-sent events from a response body until it ends. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let type = "";
  let data: string[] | undefined;
  let size = 0;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.search(/\r\n|\r|\n/)) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));
      if (line === "") {
        // The end of an event.
        if (type !== "" || data !== undefined) yield { ping: false, type, data: (data ?? []).join("\n") };
        type = "";
        data = undefined;
        size = 0;
        continue;
      }
      if (line.startsWith(":")) {
        // A comment: the server's heartbeat.
        yield { ping: true };
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") type = value;
      else if (field === "data") {
        size += value.length;
        if (size > maxSnapshotBytes) throw new Error("a stream event is too large");
        (data ??= []).push(value);
      }
    }
    if (buffer.length > maxSnapshotBytes) throw new Error("a stream line is too large");
  }
}
