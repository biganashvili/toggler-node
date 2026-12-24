import type { Logger } from "@openfeature/server-sdk";
import { debuglog, format } from "node:util";

const debug = debuglog("toggler");

/**
 * The default logger: warnings and errors to stderr, info and debug through
 * Node's debuglog (`NODE_DEBUG=toggler`), and nothing to stdout (SPEC §7.2.9).
 */
export const defaultLogger: Logger = {
  error: (...args: unknown[]) => console.error(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  info: (...args: unknown[]) => debug(format(...args)),
  debug: (...args: unknown[]) => debug(format(...args)),
};

/**
 * A message for something thrown. Node's fetch says only "fetch failed" and
 * keeps why (such as ECONNREFUSED) in the cause, so that is added.
 */
export function reason(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError") return "timed out";
  const cause = e.cause as { code?: string; message?: string } | undefined;
  const why = cause?.code ?? cause?.message;
  return why ? `${e.message} (${why})` : e.message;
}
