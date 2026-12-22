// Generate a standalone workerd config (config.capnp) for running this plugin
// on your own server next to a self-hosted CMS, the same way the CMS's
// server-workerd.mjs does. This only builds: Node and Miniflare run while
// generating, then exit; scripts/workerd.sh serves config.capnp on plain workerd.
//
//   node scripts/build-workerd.mjs               bundle, then write config.capnp
//   node scripts/build-workerd.mjs --no-bundle   write config.capnp from the last bundle
//
// Bindings and vars come from wrangler.selfhost.toml, secrets from .dev.vars,
// and HOST / PORT (default 127.0.0.1:8818) / CRON_PORT (default 8819) from .env.
// With CMS_ORIGIN (the CMS's public https origin) and CMS_LOCAL_ADDRESS (where
// that CMS listens on this machine, e.g. 127.0.0.1:8787) in .env, the plugin's
// calls to that origin go straight to the local port instead of out through
// DNS, nginx or Cloudflare. The CMS must rewrite requests to its canonical
// origin, as its server.mjs and server-workerd.mjs do for a public origin.
// State (TENANTS KV, Durable Objects) lives in .wrangler/state/v3. The config
// embeds secrets and absolute paths: regenerate it after changing any of them.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_getMiniflareWorkerOptions, unstable_readConfig } from "wrangler";

// Paths below are relative to the repo root, wherever this is run from.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const CONFIG = "wrangler.selfhost.toml";
const BUNDLE = "dist/worker/index.js";

try { process.loadEnvFile(".env"); } catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const args = new Set(process.argv.slice(2));
for (const arg of args) {
  if (arg !== "--no-bundle") throw new Error(`Unknown argument: ${arg}`);
}
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 8818);
const cronPort = Number(process.env.CRON_PORT ?? 8819);
if (![port, cronPort].every((n) => Number.isInteger(n) && n > 0 && n < 65536) || port === cronPort) {
  throw new Error("PORT and CRON_PORT must be different ports between 1 and 65535.");
}
const cmsOrigin = (process.env.CMS_ORIGIN ?? "").trim().replace(/\/+$/, "");
const cmsLocalAddress = (process.env.CMS_LOCAL_ADDRESS ?? "").trim();
if (Boolean(cmsOrigin) !== Boolean(cmsLocalAddress)) {
  throw new Error("Set both CMS_ORIGIN and CMS_LOCAL_ADDRESS, or neither.");
}
if (cmsOrigin && (!/^https:\/\/[^/]+$/.test(cmsOrigin) || new URL(cmsOrigin).origin !== cmsOrigin)) {
  throw new Error(`CMS_ORIGIN must be an https origin such as https://cms.example.com, not ${cmsOrigin}.`);
}
if (cmsLocalAddress && !/^[\w.-]+:\d{1,5}$/.test(cmsLocalAddress)) {
  throw new Error(`CMS_LOCAL_ADDRESS must be host:port such as 127.0.0.1:8787, not ${cmsLocalAddress}.`);
}
const configPath = resolve("config.capnp");
if (!args.has("--no-bundle")) {
  execFileSync("node_modules/.bin/wrangler", ["deploy", "--dry-run", "--outdir", "dist/worker", "--config", CONFIG], { stdio: "inherit" });
}
if (!existsSync(BUNDLE)) throw new Error(`No ${BUNDLE}. Run node scripts/build-workerd.mjs without --no-bundle first.`);
const config = unstable_readConfig({ config: CONFIG });
const { workerOptions } = unstable_getMiniflareWorkerOptions(CONFIG);

// Ask the installed Miniflare to assemble its binding implementations. Its
// debug export holds the Worker sources, extensions and disk service paths.
// The Node-backed assets binding is swapped for a disk service over ./views.
delete workerOptions.assets;
workerOptions.serviceBindings = {
  ...workerOptions.serviceBindings,
  VIEWS: { disk: { path: resolve("views") } },
};
const temp = mkdtempSync(join(tmpdir(), "ticket-workerd-"));
const debugPath = join(temp, "config.json");
const previousDebug = process.env.MINIFLARE_WORKERD_CONFIG_DEBUG;
process.env.MINIFLARE_WORKERD_CONFIG_DEBUG = debugPath;
let assembled;
// wrangler's helper still emits Miniflare 4-shaped options; Miniflare 5 converts them.
const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{ ...workerOptions, name: config.name, modules: [{ type: "ESModule", path: BUNDLE }] }],
  host: "127.0.0.1", port: 0, cf: false,
  resourcePersistencePath: resolve(".wrangler/state/v3"),
}));
try {
  await mf.ready;
  assembled = JSON.parse(readFileSync(debugPath, "utf8"));
} finally {
  await mf.dispose();
  if (previousDebug === undefined) delete process.env.MINIFLARE_WORKERD_CONFIG_DEBUG;
  else process.env.MINIFLARE_WORKERD_CONFIG_DEBUG = previousDebug;
  rmSync(temp, { recursive: true, force: true });
}

const plugin = `core:user:${config.name}`;
const worker = (source, bindings) => ({
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: ["service_binding_extra_handlers"],
  modules: [{ name: "main.js", esModule: source }], bindings,
});
const services = new Map(assembled.services.map((service) => [service.name, service]));
if (!services.has(plugin)) throw new Error("Installed Miniflare changed its service naming; cannot export safely.");
const views = services.get(plugin).worker.bindings.find((binding) => binding.name === "VIEWS");
if (!views?.service || !services.get(views.service.name)?.disk) throw new Error("Expected a disk-backed VIEWS binding.");
const diskName = views.service.name;
views.service = { name: "ticket:views" };
// A bare disk service sends no Content-Type; the assets binding did.
services.set("ticket:views", { name: "ticket:views", worker: worker(`
export default { async fetch(request, env) {
  const response = await env.FILES.fetch(request);
  const headers = new Headers(response.headers);
  const path = new URL(request.url).pathname;
  const types = { css: "text/css", js: "text/javascript", json: "application/json", liquid: "text/plain", svg: "image/svg+xml", html: "text/html" };
  const type = types[path.split(".").pop()];
  if (type) headers.set("Content-Type", type + "; charset=utf-8");
  return new Response(response.body, { status: response.status, headers });
} };`, [{ name: "FILES", service: { name: diskName } }]) });
// POST to the loopback cron socket runs every configured cron trigger once.
services.set("ticket:cron", { name: "ticket:cron", worker: worker(`
export default { async fetch(request, env) {
  if (request.method !== "POST") return new Response("POST required", { status: 405 });
  for (const cron of ${JSON.stringify(workerOptions.cronTriggers ?? [])}) {
    await env.PLUGIN.scheduled({ cron, scheduledTime: Date.now() });
  }
  return new Response("Scheduled jobs completed\\n");
} };`, [{ name: "PLUGIN", service: { name: plugin } }]) });

// Keep only the services reachable from the standalone sockets. Optional
// loopback bindings are for Miniflare logging/pretty errors, not storage I/O.
for (const service of services.values()) {
  if (!service.worker) continue;
  service.worker.bindings = (service.worker.bindings ?? []).filter((binding) => binding.service?.name !== "loopback");
  if (service.worker.globalOutbound?.name === "outbound:0") service.worker.globalOutbound = { name: "internet" };
  // The debug JSON omits the inMemory Void union member; spell it out below.
  if (service.worker.durableObjectStorage && !Object.keys(service.worker.durableObjectStorage).length) {
    service.worker.durableObjectStorage = { inMemory: null };
  }
}
const selected = new Map();
function visit(name) {
  if (selected.has(name)) return;
  const service = services.get(name);
  if (!service) throw new Error(`Missing standalone service: ${name}`);
  selected.set(name, service);
  function references(value, key) {
    if (typeof value === "string" && ["serviceName", "localDisk"].includes(key)) visit(value);
    else if (Array.isArray(value)) value.forEach((item) => references(item));
    else if (value && typeof value === "object") {
      if (value.name && services.has(value.name)) visit(value.name);
      for (const [childKey, child] of Object.entries(value)) if (childKey !== "name") references(child, childKey);
    }
  }
  references(service.worker);
}
// Calls to the CMS origin go to its local port; everything else goes to the
// public internet. The external service speaks plain HTTP on loopback, and
// CF-Connecting-IP marks the hop as local in the CMS's audit records.
if (cmsOrigin) {
  services.set("ticket:cms", { name: "ticket:cms", external: { address: cmsLocalAddress, http: {} } });
  services.set("ticket:outbound", { name: "ticket:outbound", worker: worker(`
export default { fetch(request, env) {
  if (new URL(request.url).origin !== ${JSON.stringify(cmsOrigin)}) return env.INTERNET.fetch(request);
  request = new Request(request);
  request.headers.set("CF-Connecting-IP", "127.0.0.1");
  return env.CMS.fetch(request);
} };`, [{ name: "CMS", service: { name: "ticket:cms" } }, { name: "INTERNET", service: { name: "internet" } }]) });
  services.get(plugin).worker.globalOutbound = { name: "ticket:outbound" };
}
visit(plugin); visit("ticket:cron");
// Outbound traffic reaches public addresses only (workerd's default, spelled
// out): the CMS must be reached by a hostname that resolves to a public IP.
selected.set("internet", { name: "internet", network: { allow: ["public"], tlsOptions: { trustBrowserCas: true } } });

function capnp(value) {
  if (value === null) return "void";
  if (Array.isArray(value)) return `[${value.map(capnp).join(",\n")}]`;
  if (typeof value === "object") return `(${Object.entries(value).map(([key, item]) => `${key} = ${capnp(item)}`).join(",\n")})`;
  // Cap'n Proto text takes \xXX escapes but not \uXXXX, which JSON.stringify
  // emits for control characters. Rewrite only unescaped \u00XX sequences.
  return JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u00([0-9a-fA-F]{2})/g, "$1\\x$2");
}
const output = {
  services: [...selected.values()], extensions: assembled.extensions,
  sockets: [
    { name: "http", address: `${host}:${port}`, http: {}, service: { name: plugin } },
    { name: "cron", address: `127.0.0.1:${cronPort}`, http: {}, service: { name: "ticket:cron" } },
  ],
};
// Write secrets to a private file on the same filesystem, then replace the
// destination atomically. An existing symlink is replaced without following it.
const configTemp = mkdtempSync(join(dirname(configPath), ".ticket-workerd-"));
try {
  const staged = join(configTemp, "config.capnp");
  writeFileSync(staged, `# Generated by scripts/build-workerd.mjs; contains local secrets.\nusing Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = ${capnp(output)};\n`, { flag: "wx", mode: 0o600 });
  renameSync(staged, configPath);
} finally {
  rmSync(configTemp, { recursive: true, force: true });
}
console.log(`Generated ${configPath}. Run: scripts/workerd.sh (or node_modules/.bin/workerd serve --experimental config.capnp)`);
console.log(`It serves on ${host}:${port}; cron socket POST http://127.0.0.1:${cronPort}/`);
if (cmsOrigin) console.log(`Calls to ${cmsOrigin} go to ${cmsLocalAddress}.`);
