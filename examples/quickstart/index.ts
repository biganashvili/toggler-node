/**
 * Shows the provider at work: it prints a flag's value and every change to
 * it, as it happens, and keeps going while the server is away. See
 * "Quickstart" in the README.
 *
 *   TOGGLER_SDK_KEY=ffs_... npx tsx examples/quickstart/index.ts
 *
 * TOGGLER_URL (default http://localhost:8080) and TOGGLER_FLAG (a boolean
 * flag; default new-checkout) point it elsewhere.
 */
import { OpenFeature, ProviderEvents, type EventDetails } from "@openfeature/server-sdk";
import { TogglerProvider } from "../../src/index.js";

const sdkKey = process.env.TOGGLER_SDK_KEY;
if (!sdkKey) {
  console.error("set TOGGLER_SDK_KEY to an environment's SDK key");
  process.exit(1);
}
const baseUrl = process.env.TOGGLER_URL ?? "http://localhost:8080";
const flag = process.env.TOGGLER_FLAG ?? "new-checkout";

const provider = new TogglerProvider({
  baseUrl,
  sdkKey,
  mode: "streaming", // changes arrive within seconds
});
const client = OpenFeature.getClient();

async function show(why: string) {
  const d = await client.getBooleanDetails(flag, false);
  const reason = d.errorCode ? `${d.reason}, ${d.errorCode}` : d.reason;
  const time = new Date().toTimeString().slice(0, 8) + "." + String(Date.now() % 1000).padStart(3, "0");
  console.log(`${time}  ${flag} = ${d.value}  (${reason}; provider ${client.providerStatus})  ${why}`);
}

// Print on every provider event: a change, going stale, coming back.
for (const type of [ProviderEvents.Ready, ProviderEvents.ConfigurationChanged, ProviderEvents.Stale, ProviderEvents.Error]) {
  OpenFeature.addHandler(type, (d?: EventDetails) => {
    const changed = (d as { flagsChanged?: string[] } | undefined)?.flagsChanged;
    void show(changed?.length ? `${type} [${changed.join(", ")}]` : type);
  });
}

// Register without waiting: the app starts even if the server is down.
OpenFeature.setProvider(provider);

await show("start");
const tick = setInterval(() => void show(""), 10_000);
process.once("SIGINT", async () => {
  clearInterval(tick);
  await OpenFeature.close(); // sends the last usage report
  process.exit(0);
});
