import { copyFileSync, constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repo = resolve(import.meta.dirname, "..");
const templates = ["screen", "settings", "menu", "dialog"];
const usage = `node scripts/mockups.mjs create NAME [--template ${templates.join("|")}]
node scripts/mockups.mjs serve NAME [--port PORT]
node scripts/mockups.mjs build NAME
node scripts/mockups.mjs catalog [TERM]`;

export function scenePath(name, base = repo) {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name ?? "")) throw Error("Use a short lowercase name without paths");
  let directory = realpathSync(base);
  for (const part of ["target", "mockups", name]) {
    directory = join(directory, part);
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error(`Expected a directory, not a link or file: ${directory}`);
  }
  return directory;
}

export function create(directory, template) {
  if (!templates.includes(template)) throw Error(usage);
  mkdirSync(resolve(directory, ".."), { recursive: true });
  mkdirSync(directory);
  copyFileSync(join(repo, "app/mockups/templates", template + ".svelte"), join(directory, "App.svelte"), constants.COPYFILE_EXCL);
}

async function main() {
  const { positionals: [action, name, ...extra], values } = parseArgs({
    allowPositionals: true, options: { template: { type: "string" }, port: { type: "string" }, help: { type: "boolean" } },
  });
  if (!action || values.help) return console.log(usage);
  if (extra.length || (values.template && action !== "create") || (values.port && action !== "serve")) throw Error(usage);
  if (action === "catalog") {
    const { catalog } = await import("../app/mockups/catalog.mjs");
    return console.log(catalog(name));
  }
  const directory = scenePath(name);
  if (action === "create") {
    create(directory, values.template ?? "screen");
    console.log(`Created ${directory}/App.svelte\nnode scripts/mockups.mjs serve ${name}`);
    return;
  }
  if (!["serve", "build"].includes(action)) throw Error(usage);
  if (!lstatSync(join(directory, "App.svelte"), { throwIfNoEntry: false })?.isFile()) {
    throw Error(`Missing App.svelte. Run node scripts/mockups.mjs create ${name}`);
  }
  const { serve, snapshot } = await import("../app/mockups/vite.mjs");
  if (action === "build") return console.log(await snapshot(directory));
  const port = Number(values.port ?? 5180);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid port");
  const server = await serve(directory, port, values.port !== undefined);
  console.log(server.resolvedUrls.local[0]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
