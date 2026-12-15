import { lstatSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { materialIconSources } from "../src/lib/historyIcons.ts";

const root = import.meta.dirname;
const app = resolve(root, "..");
const src = join(app, "src");
const entry = '<script type="module" src="/main.js"></script>';

// Use Oxbow's associations, including light variants. A file: snapshot has no asset server.
function icons() {
  const id = "virtual:history-icon-assets";
  return {
    name: "mockup-icons",
    resolveId(source) { if (source === id) return "\0" + id; },
    load(source) {
      if (source !== "\0" + id) return;
      const files = materialIconSources().map(file => {
        const svg = readFileSync(join(app, "node_modules/material-icon-theme/icons", file));
        return [file, "data:image/svg+xml;base64," + svg.toString("base64")];
      });
      return "export default " + JSON.stringify(Object.fromEntries(files));
    },
  };
}

function config(directory) {
  return {
    root, configFile: false, publicDir: false, envDir: false, logLevel: "warn",
    cacheDir: join(directory, ".vite"),
    plugins: [svelte({
      configFile: false,
      onwarn(warning, report) {
        if (warning.code === "state_referenced_locally" && warning.filename?.endsWith("prefs.svelte.ts")) return;
        report(warning);
      },
    }), icons()],
    resolve: {
      dedupe: ["svelte", "@tauri-apps/api"],
      alias: [
        { find: "@scene", replacement: directory },
        { find: "@preview", replacement: root },
        { find: "@lib", replacement: join(src, "lib") },
        // Shiki uses a separate module worker. The portable preview shows plain code.
        { find: /^\.\/codeSyntaxWorker(?:\.ts)?$/, replacement: join(root, "plain.js") },
      ],
    },
  };
}

export async function serve(directory, port, strictPort) {
  const server = await createServer({
    ...config(directory),
    server: {
      host: "127.0.0.1", port, strictPort,
      fs: { allow: [root, directory, src, join(app, "node_modules"), join(app, "code-theme-default.json")] },
    },
  });
  try {
    await server.listen();
    return server;
  } catch (error) {
    await server.close();
    throw error;
  }
}

export async function snapshot(directory) {
  const result = await build({
    ...config(directory),
    build: {
      target: "safari16", write: false, cssCodeSplit: false, reportCompressedSize: false,
      lib: { entry: join(root, "main.js"), name: "OxbowMockup", formats: ["iife"], fileName: "mockup", cssFileName: "mockup" },
    },
  });
  const { output } = result[0] ?? result;
  const scripts = output.filter(file => file.type === "chunk");
  const styles = output.filter(file => file.fileName.endsWith(".css"));
  if (scripts.length !== 1 || scripts[0].imports.length || styles.length + 1 !== output.length) {
    throw Error("Preview requires external assets. Inline them before exporting.");
  }
  const js = scripts[0].code.replace(/<\/script/gi, "<\\/script");
  const css = styles.map(file => file.source).join("\n").replace(/<\/style/gi, "<\\/style");
  const html = readFileSync(join(root, "index.html"), "utf8")
    .replace("</head>", () => `<style>${css}</style></head>`)
    .replace(entry, () => `<script>${js}</script>`);
  const dist = join(directory, "dist");
  mkdirSync(dist, { recursive: true });
  const file = join(dist, "index.html");
  if (!lstatSync(dist).isDirectory() || lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw Error("Refusing to export through a symlink");
  }
  writeFileSync(file, html);
  return file;
}
