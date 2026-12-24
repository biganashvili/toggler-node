/**
 * The conformance test adapter for this provider: a small HTTP server the
 * Toggler conformance runner drives (see the conformance suite's README in
 * the main Toggler repository).
 *
 *   npx tsx conformance/adapter.ts --addr 127.0.0.1:7000
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  OpenFeature,
  ProviderEvents,
  type Client,
  type EvaluationDetails,
  type EventDetails,
  type JsonValue,
} from "@openfeature/server-sdk";
import { TogglerProvider, type TogglerOptions } from "../src/index.js";

const { values } = parseArgs({ options: { addr: { type: "string", default: "127.0.0.1:7000" } } });
const [host, port] = splitAddr(values.addr!);

interface EventJSON {
  type: string;
  flagsChanged: string[];
}

/** One provider, bound to its own OpenFeature domain. */
interface Instance {
  client: Client;
  events: EventJSON[];
  tmpDir?: string;
}

let current: Instance | undefined;
let runs = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Runs /init and /shutdown one at a time; a failure doesn't hold up the next. */
function serially<T>(f: () => Promise<T>): Promise<T> {
  const p = queue.then(f);
  queue = p.catch(() => {});
  return p;
}

const recorded = [ProviderEvents.Ready, ProviderEvents.Error, ProviderEvents.Stale, ProviderEvents.ConfigurationChanged];

async function init(body: { baseUrl: string; sdkKey: string; options?: Record<string, unknown> }) {
  await shutdown();
  const inst: Partial<Instance> & { events: EventJSON[] } = { events: [] };
  const opts: TogglerOptions = {
    baseUrl: body.baseUrl,
    sdkKey: body.sdkKey,
    logger: { error: console.error, warn: console.error, info: console.error, debug: () => {} },
  };
  for (const [name, v] of Object.entries(body.options ?? {})) {
    switch (name) {
      case "mode":
      case "pollInterval":
      case "requestTimeout":
      case "staleAfter":
      case "usageReporting":
      case "bootstrap":
        (opts as unknown as Record<string, unknown>)[name] = v; // as they are, per the README
        break;
      case "bootstrapFile":
        inst.tmpDir = await mkdtemp(join(tmpdir(), "toggler-bootstrap-"));
        opts.bootstrap = join(inst.tmpDir, "flags.json");
        await writeFile(opts.bootstrap, JSON.stringify(v));
        break;
      default:
        throw new BadRequest(`option ${name}: unknown option`);
    }
  }
  let provider: TogglerProvider;
  try {
    provider = new TogglerProvider(opts);
  } catch (e) {
    await cleanup(inst);
    throw new BadRequest((e as Error).message);
  }
  const domain = `conformance-${++runs}`;
  const ready = OpenFeature.setProviderAndWait(domain, provider);
  // Handlers go on after the provider is bound, so they hear only its events
  // and not the default provider's READY.
  const client = OpenFeature.getClient(domain);
  let inited: () => void;
  const initEvent = new Promise<void>((resolve) => (inited = resolve));
  for (const type of recorded) {
    client.addHandler(type, (d?: EventDetails) => {
      inst.events.push({ type, flagsChanged: (d as { flagsChanged?: string[] } | undefined)?.flagsChanged ?? [] });
      if (type === ProviderEvents.Ready || type === ProviderEvents.Error) inited();
    });
  }
  inst.client = client;
  current = inst as Instance;
  await ready.catch(() => {}); // a failed init is no adapter failure: the status says ERROR
  // The status is set before the init event's handlers run.
  await Promise.race([initEvent, new Promise((r) => setTimeout(r, 5_000))]);
  return { status: client.providerStatus };
}

/** Shuts the current provider down. Its events and status stay readable. */
async function shutdown() {
  if (!current) return;
  await OpenFeature.clearProviders().catch((e) => console.error("shutting the provider down:", e));
  await cleanup(current);
}

async function cleanup(inst: { tmpDir?: string }) {
  if (inst.tmpDir) await rm(inst.tmpDir, { recursive: true, force: true });
  inst.tmpDir = undefined;
}

async function evaluate(body: { flag: string; type: string; default: JsonValue }) {
  if (!current) throw new BadRequest("no provider; call /init first", 409);
  const c = current.client;
  let d: EvaluationDetails<JsonValue>;
  switch (body.type) {
    case "boolean":
      d = await c.getBooleanDetails(body.flag, body.default as boolean);
      break;
    case "string":
      d = await c.getStringDetails(body.flag, body.default as string);
      break;
    case "number":
      d = await c.getNumberDetails(body.flag, body.default as number);
      break;
    case "object":
      d = await c.getObjectDetails(body.flag, body.default);
      break;
    default:
      throw new BadRequest(`unknown type ${JSON.stringify(body.type)}`);
  }
  return { value: d.value, reason: d.reason ?? "", errorCode: d.errorCode ?? "" };
}

class BadRequest extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const routes: Record<string, (body: never) => unknown> = {
  "POST /init": (b) => serially(() => init(b)),
  "POST /evaluate": (b) => evaluate(b),
  "GET /status": () => ({ status: current?.client.providerStatus ?? "NOT_READY" }),
  "GET /events": () => ({ events: current?.events ?? [] }),
  "POST /shutdown": () => serially(shutdown).then(() => ({})),
};

async function handle(req: IncomingMessage, res: ServerResponse) {
  const route = routes[`${req.method} ${req.url}`];
  let status = 200;
  let out: unknown;
  try {
    if (!route) throw new BadRequest("not found", 404);
    let text = "";
    for await (const chunk of req) text += chunk;
    out = await route((text ? JSON.parse(text) : {}) as never);
  } catch (e) {
    status = e instanceof BadRequest ? e.status : 500;
    out = { error: (e as Error).message };
  }
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(out));
}

function splitAddr(addr: string): [string, number] {
  const i = addr.lastIndexOf(":");
  return [addr.slice(0, i) || "127.0.0.1", Number(addr.slice(i + 1))];
}

createServer((req, res) => void handle(req, res)).listen(port, host, () => {
  console.error(`conformance adapter listening on ${host}:${port}`);
});
