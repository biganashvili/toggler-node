import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Flags = Record<string, { type: string; value: unknown }>;

export interface Recorded {
  path: string;
  ifNoneMatch?: string;
  lastEventId?: string;
}

/** A Toggler SDK API for tests (SPEC §4): flags, stream and usage. */
export class FakeServer {
  flags: Flags = {};
  version = 1;
  /** How the SDK endpoints answer. */
  answer: "ok" | "unauthorized" | "hang" = "ok";
  stream: "ok" | "refuse" = "ok";
  usageStatus = 202;
  requests: Recorded[] = [];
  usage: { window_start: string; window_end: string; flags: Record<string, number> }[] = [];
  private streams = new Set<ServerResponse>();
  private server: Server = this.newServer();
  private port = 0;

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  count(path: string) {
    return this.requests.filter((r) => r.path === path).length;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  /** Refuses connections until up(). */
  async down() {
    this.dropStreams();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  async up() {
    this.server = this.newServer();
    await this.start();
  }

  async stop() {
    await this.down().catch(() => {});
  }

  /** Serves these flags at the next version, and pushes them to open streams. */
  setFlags(flags: Flags) {
    this.flags = flags;
    this.version++;
    for (const res of this.streams) this.sendSnapshot(res);
  }

  /** Sends a raw event to open streams. */
  send(raw: string) {
    for (const res of this.streams) res.write(raw);
  }

  ping() {
    this.send(": ping\n\n");
  }

  dropStreams() {
    for (const res of this.streams) res.destroy();
    this.streams.clear();
  }

  private body() {
    return JSON.stringify({ version: this.version, flags: this.flags });
  }

  private sendSnapshot(res: ServerResponse) {
    res.write(`event: snapshot\nid: ${this.version}\ndata: ${this.body()}\n\n`);
  }

  private newServer() {
    return createServer((req, res) => void this.handle(req, res));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let text = "";
    for await (const chunk of req) text += chunk;
    const path = req.url ?? "";
    this.requests.push({
      path,
      ifNoneMatch: req.headers["if-none-match"] as string | undefined,
      lastEventId: req.headers["last-event-id"] as string | undefined,
    });
    if (this.answer === "hang") return; // never answers
    if (this.answer === "unauthorized" || req.headers.authorization !== "Bearer ffs_test") {
      res.writeHead(401).end();
      return;
    }
    const etag = `"${this.version}"`;
    if (path === "/sdk/v1/flags") {
      if (req.headers["if-none-match"] === etag) res.writeHead(304).end();
      else res.writeHead(200, { "Content-Type": "application/json", ETag: etag }).end(this.body());
    } else if (path === "/sdk/v1/stream") {
      if (this.stream === "refuse") {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      this.streams.add(res);
      res.on("close", () => this.streams.delete(res));
      this.sendSnapshot(res);
    } else if (path === "/sdk/v1/usage") {
      if (this.usageStatus < 300) this.usage.push(JSON.parse(text));
      res.writeHead(this.usageStatus).end();
    } else {
      res.writeHead(404).end();
    }
  }
}
