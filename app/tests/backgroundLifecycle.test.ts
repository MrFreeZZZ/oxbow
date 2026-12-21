// Run the actual background effects with real Svelte reactivity and controlled image I/O.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { isAbstractBackground, renderAbstractSvgUrl, resolveBackgroundSource } from "../src/lib/abstractBackgrounds.ts";
import {
  backgroundOpacity,
  backgroundType,
  branchPhotoOpacity,
  effectiveBackgroundOpacity,
  sidebarGlassFill,
  sidebarNarrowGlassFill,
} from "../src/lib/background.ts";
import { MAX_PIXELS, pictureSize, Urls, inTurn } from "../src/lib/pictures.ts";
import { branchBackdrop } from "../src/lib/branchPalettes.ts";
import { CODE_THEMES, lineNumberVariables, themeVariables } from "../src/lib/themes.ts";

const source = fs.readFileSync(new URL("../src/lib/background.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const compiled = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "background.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const png = new Uint8Array(24);
png.set([137, 80, 78, 71, 13, 10, 26, 10]);
png.set([73, 72, 68, 82], 12);
new DataView(png.buffer).setUint32(16, 10);
new DataView(png.buffer).setUint32(20, 10);

async function settle() {
  runtime.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  runtime.flush();
}

function fixture(render = true) {
  let version = "v1";
  const handlers = new Map<string, (event: { payload: any }) => void>();
  const events: { name: string; payload: any }[] = [];
  const emit = async (name: string, payload: any) => { events.push({ name, payload }); };
  const listen = async (name: string, callback: (event: { payload: any }) => void) => { handlers.set(name, callback); return () => { handlers.delete(name); }; };
  const selection = runtime.state({ source: "none", image: "", pending: false, tagEcho: true });
  const activeTheme = runtime.state(CODE_THEMES[0]);
  const reads: ReturnType<typeof deferred<Uint8Array>>[] = [];
  const decodes: { src: string; work: ReturnType<typeof deferred<void>> }[] = [];
  const live = new Set<string>();
  const roots: (() => void)[] = [];
  const window = new EventTarget();
  class OwnedUrls extends Urls {
    own = new Set<string>();
    override make(blob: Blob) {
      const url = super.make(blob);
      this.own.add(url);
      live.add(url);
      return url;
    }
    override close() {
      super.close();
      for (const url of this.own) live.delete(url);
      this.own.clear();
    }
  }
  class Image {
    src = "";
    decode() {
      const work = deferred<void>();
      decodes.push({ src: this.src, work });
      return work.promise;
    }
  }
  const preview = runtime.state<number | null>(null);
  const windowPhoto = { opacity: 0 };
  const prefs = {
    get: (key: string) => {
      if (key.endsWith("intensity")) return 40;
      if (key.endsWith("tagEcho")) return runtime.get(selection).tagEcho;
      return runtime.get(selection)[key.endsWith("source") ? "source" : "image"];
    },
    pending: () => runtime.get(selection).pending,
  };
  const api = { backgroundImageVersion: async () => version, backgroundImage: () => { const read = deferred<Uint8Array>(); reads.push(read); return read.promise; } };
  const module = Function(
    "emit", "listen", "$", "api", "prefs", "backgroundType", "branchPhotoOpacity",
    "MAX_PIXELS", "pictureSize", "Urls", "inTurn", "Image", "window",
    "isAbstractBackground", "renderAbstractSvgUrl", "resolveBackgroundSource",
    "windowPhoto", "backgroundIntensity", "effectiveLook", "effectiveCodeTheme",
    `${compiled}; return { background, backgroundContext, setBackgroundContext, followBackground, followBackgroundStatus, retryBackground };`,
  )(
    emit, listen, { ...runtime, effect_root: (fn: () => void) => { const stop = runtime.effect_root(fn); roots.push(stop); return stop; } },
    api, prefs, backgroundType, branchPhotoOpacity, MAX_PIXELS, pictureSize, OwnedUrls, inTurn, Image, window,
    isAbstractBackground, renderAbstractSvgUrl, resolveBackgroundSource,
    windowPhoto, { get value() { return runtime.get(preview); } }, () => runtime.get(activeTheme).look, () => runtime.get(activeTheme),
  );
  if (render) module.followBackground();
  else roots.push(runtime.effect_root(() => module.followBackgroundStatus()));
  runtime.flush();
  return {
    ...module, reads, decodes, live, window, events, handlers, windowPhoto, preview, activeTheme,
    version(value: string) { version = value; },
    select(source: string, image = "", pending = false, tagEcho = true) {
      runtime.set(selection, { source, image, pending, tagEcho });
      runtime.flush();
    },
    setTheme(id: string) {
      runtime.set(activeTheme, CODE_THEMES.find((t) => t.id === id) ?? CODE_THEMES[0]);
      runtime.flush();
    },
    stop() { roots.forEach((stop) => stop()); assert.equal(live.size, 0); },
  };
}

test("a custom read finishing after an abstract preset switch cannot replace that preset", async () => {
  const f = fixture();
  try {
    f.select("custom", "/old.png");
    await settle();
    f.select("oxbow");
    await settle();
    assert.equal(f.background.kind, "abstract");
    assert.ok(f.background.url.startsWith("data:image/svg+xml;charset=utf-8,"));
    f.reads[0].resolve(png);
    await settle();
    assert.equal(f.background.kind, "abstract");
    assert.equal(f.background.problem, "");
    assert.equal(f.decodes.length, 0);
    assert.equal(f.live.size, 0);
  } finally { f.stop(); }
});

test("legacy seasonal presets resolve to Horizon and adapt to theme and repo context", async () => {
  const f = fixture();
  try {
    f.select("summer");
    await settle();
    assert.equal(f.background.kind, "abstract");
    const firstUrl = f.background.url;
    assert.ok(firstUrl.startsWith("data:image/svg+xml;charset=utf-8,"));

    f.setBackgroundContext("/Demo/acme-api", "#007bed");
    await settle();
    assert.notEqual(f.background.url, firstUrl);
    const taggedUrl = f.background.url;

    f.setTheme("tokyo/dark");
    await settle();
    assert.notEqual(f.background.url, taggedUrl);
  } finally { f.stop(); }
});

test("a stale custom decode cannot replace the newer file and releases its URL", async () => {
  const f = fixture();
  try {
    f.select("custom", "/old.png");
    await settle();
    f.reads[0].resolve(png);
    await settle();
    const old = f.decodes[0];
    f.select("custom", "/new.png");
    await settle();
    assert.equal(f.live.has(old.src), false);
    f.reads[1].resolve(png);
    await settle();
    const newest = f.decodes[1];
    newest.work.resolve();
    await settle();
    old.work.resolve();
    await settle();
    assert.equal(f.background.url, newest.src);
    assert.deepEqual([...f.live], [newest.src]);
  } finally { f.stop(); }
});

test("None stays off when an earlier custom decode fails", async () => {
  const f = fixture();
  try {
    f.select("custom", "/broken.png");
    await settle();
    f.reads[0].resolve(png);
    await settle();
    f.select("none");
    f.decodes[0].work.reject(new Error("Old decode failed"));
    await settle();
    assert.equal(f.background.url, "");
    assert.equal(f.background.kind, "none");
    assert.equal(f.background.loading, false);
    assert.equal(f.background.problem, "");
  } finally { f.stop(); }
});

test("custom reads wait for saved preferences and Retry recovers from a read error", async () => {
  const f = fixture();
  try {
    f.select("custom", "/new.png", true);
    await settle();
    assert.equal(f.reads.length, 0);
    f.select("custom", "/new.png");
    await settle();
    f.reads[0].reject(new Error("File missing"));
    await settle();
    assert.match(f.background.problem, /File missing/);
    assert.equal(f.background.loading, false);
    f.retryBackground();
    await settle();
    f.reads[1].resolve(png);
    await settle();
    f.decodes[0].work.resolve();
    await settle();
    assert.equal(f.background.url, f.decodes[0].src);
    assert.equal(f.background.problem, "");
  } finally { f.stop(); }
});

test("focus refresh retains the displayed image until its replacement decodes", async () => {
  const f = fixture();
  try {
    f.select("custom", "/photo.png");
    await settle();
    f.reads[0].resolve(png);
    await settle();
    f.decodes[0].work.resolve();
    await settle();
    const shown = f.background.url;
    f.version("v2");
    f.window.dispatchEvent(new Event("focus"));
    await settle();
    assert.equal(f.background.url, shown);
    assert.ok(f.live.has(shown), "the displayed URL stays valid while refreshing");
    f.reads[1].resolve(png);
    await settle();
    assert.equal(f.background.url, shown);
    f.decodes[1].work.resolve();
    await settle();
    assert.equal(f.background.url, f.decodes[1].src);
    assert.equal(f.live.size, 1);
  } finally { f.stop(); }
});

test("unchanged custom files do not reread or decode on focus; Retry still forces a read", async () => {
  const f = fixture();
  try {
    f.select("custom", "/photo.png");
    await settle();
    f.reads[0].resolve(png);
    await settle();
    f.decodes[0].work.resolve();
    await settle();
    f.window.dispatchEvent(new Event("focus"));
    await settle();
    assert.equal(f.reads.length, 1);
    assert.equal(f.decodes.length, 1);
    f.retryBackground();
    await settle();
    assert.equal(f.reads.length, 2);
    f.reads[1].resolve(png);
    await settle();
    f.decodes[1].work.resolve();
    await settle();
  } finally { f.stop(); }
});

test("Settings derives branch contrast opacity immediately for abstract presets without decoding", async () => {
  const settings = fixture(false);
  try {
    settings.select("contours");
    await settle();
    assert.equal(settings.windowPhoto.opacity, branchPhotoOpacity("abstract", 40, false));
    runtime.set(settings.preview, 80);
    runtime.flush();
    assert.equal(settings.windowPhoto.opacity, branchPhotoOpacity("abstract", 80, false));
    settings.select("none");
    await settle();
    assert.equal(settings.windowPhoto.opacity, 0);
    assert.equal(settings.decodes.length, 0);
  } finally { settings.stop(); }
});

test("Settings observes custom decode errors, ignores stale selections, and forwards Retry without decoding", async () => {
  const f = fixture(false);
  try {
    f.select("custom", "/photo.png");
    await settle();
    const report = f.handlers.get("background-status")!;
    report({ payload: { selection: JSON.stringify(["custom", "/old.png"]), decoded: true, loading: false, problem: "stale" } });
    assert.equal(f.background.problem, "");
    report({ payload: { selection: JSON.stringify(["custom", "/photo.png"]), decoded: false, loading: false, problem: "Decode failed" } });
    assert.equal(f.background.problem, "Decode failed");
    f.retryBackground();
    await settle();
    assert.ok(f.events.some((event: { name: string }) => event.name === "background-retry"));
    assert.equal(f.reads.length, 0);
    assert.equal(f.decodes.length, 0);
  } finally { f.stop(); }
});

test("a failed custom decode is reported by the rendering window and releases its URL", async () => {
  const f = fixture();
  try {
    f.select("custom", "/broken.png");
    await settle();
    f.reads[0].resolve(png);
    await settle();
    f.decodes[0].work.reject(new Error("Decode failed"));
    await settle();
    assert.equal(f.live.size, 0);
    assert.equal(f.background.url, "");
    assert.ok(f.events.some((event: { name: string; payload: { problem?: string } }) => event.name === "background-status" && event.payload.problem?.includes("Decode failed")));
  } finally { f.stop(); }
});

test("intensity updates opacity and diff numbers, and only abstract presets disable the filter", () => {
  const component = fs.readFileSync(new URL("../src/lib/WindowBackground.svelte", import.meta.url), "utf8");
  const script = component.slice(component.indexOf(">") + 1, component.indexOf("</script>"))
    .replace(/^\s*import .*;$/gm, "");
  const js = compileModule(
    ts.transpile(`function mount() {${script}}`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
    { filename: "windowBackground.svelte.js", generate: "client" },
  ).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const intensity = runtime.state(25);
  const transparency = runtime.state(70);
  const url = runtime.state("data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E");
  const kind = runtime.state<"none" | "abstract" | "custom">("abstract");
  const background = {
    get url() { return runtime.get(url); },
    get kind() { return runtime.get(kind); },
    position: "center",
  };
  const windowPhoto = { opacity: 0 };
  const writes: string[] = [];
  const writtenValues = new Map<string, string>();
  const dataset = new Proxy({}, {
    set(target, property, value) { writes.push(String(property)); return Reflect.set(target, property, value); },
    deleteProperty(target, property) { writes.push(String(property)); return Reflect.deleteProperty(target, property); },
  });
  const document = { documentElement: { dataset, style: {
    setProperty(property: string, value: string) { writes.push(property); writtenValues.set(property, value); },
    removeProperty(property: string) { writes.push(`remove:${property}`); writtenValues.delete(property); },
  } } };
  let destroy = () => {};
  const mount = Function(
    "$", "background", "backgroundIntensity", "sidebarTransparency",
    "branchPhotoOpacity", "effectiveBackgroundOpacity", "sidebarGlassFill", "sidebarNarrowGlassFill",
    "document", "effectiveLook", "followBackground", "onDestroy", "prefs", "windowPhoto",
    "effectiveCodeTheme", "branchBackdrop", "lineNumberVariables", "themeVariables",
    `${js}; return mount;`,
  )(
    runtime, background, { get value() { return runtime.get(intensity); } }, { get value() { return runtime.get(transparency); } },
    branchPhotoOpacity, effectiveBackgroundOpacity, sidebarGlassFill, sidebarNarrowGlassFill,
    document, () => "light", () => {}, (callback: () => void) => { destroy = callback; }, { get: () => 20 }, windowPhoto,
    () => CODE_THEMES[0], branchBackdrop, lineNumberVariables, themeVariables,
  );
  const close = runtime.effect_root(mount);
  try {
    runtime.flush();
    assert.deepEqual(dataset, { background: "on" });
    assert.ok(writes.includes("--window-background-filter"));
    assert.equal(writtenValues.get("--sidebar-glass-fill"), "30%");
    assert.equal(writtenValues.get("--sidebar-glass-narrow-fill"), "62%");
    assert.equal(writtenValues.get("--sidebar-glass-backdrop"), "blur(24px) saturate(175%)");
    writes.length = 0;
    runtime.set(intensity, 50);
    runtime.flush();
    assert.deepEqual(writes.filter(key => !key.startsWith("--photo-no-")), ["--window-background-opacity"]);
    assert.ok(writes.includes("--photo-no-add-whole"));
    const numbers = lineNumberVariables(CODE_THEMES[0], themeVariables(CODE_THEMES[0]), {
      windowColor: "#ffffff", brightness: 1, opacity: effectiveBackgroundOpacity("abstract", 50, false),
    });
    for (const [name, value] of Object.entries(numbers)) assert.equal(writtenValues.get(name), value);
    assert.equal(windowPhoto.opacity, branchPhotoOpacity("abstract", 50, false));

    writes.length = 0;
    runtime.set(transparency, 0);
    runtime.flush();
    assert.deepEqual(writes, ["--sidebar-glass-fill", "--sidebar-glass-narrow-fill", "--sidebar-glass-backdrop"]);
    assert.equal(writtenValues.get("--sidebar-glass-fill"), "100%");
    assert.equal(writtenValues.get("--sidebar-glass-narrow-fill"), "100%");
    assert.equal(writtenValues.get("--sidebar-glass-backdrop"), "none");

    writes.length = 0;
    runtime.set(kind, "custom");
    runtime.flush();
    assert.ok(writes.includes("remove:--window-background-filter"));
    assert.equal(windowPhoto.opacity, backgroundOpacity(50, false));

    runtime.set(intensity, 0);
    runtime.flush();
    assert.deepEqual(dataset, {});
    assert.equal(windowPhoto.opacity, 0);
    assert.ok(!writes.includes("remove:--window-background-image"), "zero intensity keeps the decoded photo");

    writes.length = 0;
    runtime.set(url, "");
    runtime.flush();
    assert.deepEqual(writes, ["remove:--window-background-image"]);
  } finally { close(); destroy(); }
});
