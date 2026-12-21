import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import { SvelteSet } from "svelte/reactivity";
import { LOOK_KEYS, THEME_SLOTS, writeLookCache } from "../src/lib/lookCache.ts";
import * as runtime from "svelte/internal/client";
import { createThemeCatalog, renderKey } from "../src/lib/themeCatalog.ts";
import { codeThemeSetting, resolveCodeTheme, sortedCodeThemes, themeVariables } from "../src/lib/themes.ts";
import type { ThemePreview, PreviewSnapshot, PreviewChoice } from "../src/lib/themePreview.svelte.ts";

function compile(file: string, name: string) {
  let source = fs.readFileSync(new URL("../src/lib/" + file + ".svelte.ts", import.meta.url), "utf8")
    .split("export const themeStore")[0].replace(/^import .*$/gm, "").replace(/^export /gm, "");
  if (file === "prefs") source = source.slice(source.indexOf("let cachedLook"), source.indexOf("/** A signature"));
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
  return compileModule(js, { filename: file + ".svelte.js", generate: "client" }).js.code
    .replace(/^import .*$/gm, "") + ";return " + name;
}

const Controller = Function("$", compile("themePreview", "ThemePreview"))(runtime);
const storeCode = compile("themeStore", "ThemeStore");
const base = "github/dark";
const b = { id: "ayu/light", revision: "builtin" };
const c = { id: "material/dark", revision: "builtin" };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function setup() {
  const windows: ThemePreview[] = [];
  let snapshot: PreviewSnapshot = { version: 0, session: null };
  const publish = (session: PreviewSnapshot["session"]) => {
    snapshot = { version: snapshot.version + 1, session };
    for (const window of windows) window.receive(snapshot);
    return snapshot;
  };
  const writes: string[] = [];
  const disk = { id: base };
  const transport = {
    beginThemePreview: async () => publish({
      sessionId: 7, owner: "settings", slot: "oxbow.theme.dark", baseRevision: 4, sequence: 0, prepared: null, pending: false,
    }),
    previewTheme: async (_session: number, sequence: number, prepared: PreviewChoice | null, pending = false) =>
      publish({ ...snapshot.session!, sequence, pending, prepared: pending ? structuredClone(snapshot.session!.prepared) : prepared }),
    cancelThemePreview: async () => publish(null),
    acceptTheme: async (_session: number, sequence: number) => {
      assert.equal(sequence, snapshot.session!.sequence);
      writes.push(snapshot.session!.prepared!.id);
      disk.id = writes[0];
      publish(null);
    },
  };
  async function open() {
    const keys: string[] = [];
    const Store = Function("$", "createThemeCatalog", "renderKey", "resolveCodeTheme", "sortedCodeThemes",
      "codeSyntaxWorker", storeCode)(runtime, createThemeCatalog, renderKey, resolveCodeTheme, sortedCodeThemes,
      { setTheme: (key: string) => keys.push(key) });
    const store = new Store();
    await store.select(disk.id, "dark");
    const label = windows.length ? "main" : "settings";
    const controller: ThemePreview = new Controller(transport, store, () => label);
    windows.push(controller);
    controller.receive(snapshot);
    return { controller, store, keys };
  }
  const owner = await open();
  const other = await open();
  const controller = owner.controller;
  await controller.begin("oxbow.theme.dark");
  return { owner, other, controller, transport, writes, disk, open, publish, snapshot: () => snapshot };
}

test("A → B → C → Escape cancels delayed work in both windows, including reversed replies", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { controller, owner, other, writes, disk, snapshot } = await setup();
  const loads = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let calls = 0;
  const prepare = owner.store.preparePreview.bind(owner.store);
  owner.store.preparePreview = async (choice: PreviewChoice, signal: AbortSignal) => {
    await loads[calls++].promise;
    return prepare(choice, signal);
  };
  controller.highlight(b);
  t.mock.timers.tick(199);
  await tick();
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(controller.loading, true);
  controller.highlight(c);
  t.mock.timers.tick(200);
  await tick();
  assert.equal(calls, 2);
  const stale = snapshot();
  await controller.cancel();
  for (const load of loads.reverse()) {
    load.resolve();
    await tick();
  }
  other.controller.receive(stale);
  assert.deepEqual(owner.keys, [base]);
  assert.deepEqual(other.keys, [base]);
  assert.deepEqual(writes, []);
  assert.equal(disk.id, base);
});

test("a slow subscriber finishes B while C is pending, just like a newly opened window", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { controller, other, owner, open, writes } = await setup();
  const ready = Promise.withResolvers<void>();
  const prepare = other.store.preparePreview.bind(other.store);
  const calls: PreviewChoice[] = [];
  other.store.preparePreview = async (choice: PreviewChoice, signal: AbortSignal) => {
    calls.push(choice);
    await ready.promise;
    return prepare(choice, signal);
  };
  controller.highlight(b);
  t.mock.timers.tick(200);
  await tick();
  assert.equal(owner.store.active.key, b.id);
  assert.equal(other.store.active.key, base);
  controller.highlight(c);
  const late = await open();
  ready.resolve();
  await tick();
  assert.deepEqual(calls, [b]);
  assert.equal(other.store.active.key, b.id);
  assert.equal(late.store.active.key, b.id);
  t.mock.timers.tick(200);
  await tick();
  for (const window of [owner, other, late]) assert.equal(window.store.active.key, c.id);
  assert.deepEqual(writes, []);
});

test("a pending snapshot can carry a newer prepared revision if an event was skipped", async () => {
  const { other, snapshot, publish } = await setup();
  const ready = Promise.withResolvers<void>();
  const prepare = other.store.preparePreview.bind(other.store);
  other.store.preparePreview = async (choice: PreviewChoice, signal: AbortSignal) => {
    if (choice.revision === "old") await ready.promise;
    return prepare(choice, signal);
  };
  publish({ ...snapshot().session!, sequence: 1, prepared: { ...b, revision: "old" } });
  publish({ ...snapshot().session!, sequence: 3, pending: true, prepared: b });
  ready.resolve();
  await tick();
  assert.equal(other.store.active.key, b.id);
  assert.equal(other.controller.error, undefined);
});

test("Enter before debounce waits for the selected theme once, even if the owner closes during save", async () => {
  const { controller, owner, other, writes, transport, publish } = await setup();
  const ready = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const prepare = owner.store.preparePreview.bind(owner.store);
  owner.store.preparePreview = async (choice: PreviewChoice, signal: AbortSignal) => { await ready.promise; return prepare(choice, signal); };
  transport.acceptTheme = async () => { writes.push(other.store.active.key); await save.promise; };
  controller.highlight(b);
  controller.highlight(c);
  const first = controller.accept();
  const second = controller.accept();
  await tick();
  assert.deepEqual(writes, []);
  ready.resolve();
  await tick();
  assert.deepEqual(writes, [c.id]);
  publish(null);
  save.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(writes, [c.id]);
});

test("a new window gets the preview, cancellation restores the latest committed selection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { controller, other, open, writes, disk, snapshot, publish } = await setup();
  controller.highlight(b);
  t.mock.timers.tick(200);
  await tick();
  const late = await open();
  await tick();
  const stale = snapshot();
  assert.equal(other.store.active.key, b.id);
  assert.equal(late.store.active.key, b.id);
  assert.equal(disk.id, base);
  await other.store.select(c.id, "dark");
  assert.equal(other.store.active.key, b.id);
  publish(null);
  other.controller.receive(stale);
  assert.equal(other.store.active.key, c.id);
  assert.equal(late.store.active.key, base);
  assert.deepEqual(writes, []);
});

test("preparation and write errors allow retry, Escape during Enter prevents a write", async () => {
  const { controller, owner, other, writes, transport, publish, snapshot, disk, open } = await setup();
  const prepare = owner.store.preparePreview.bind(owner.store);
  owner.store.preparePreview = async () => { throw Error("missing"); };
  controller.highlight(b);
  await controller.accept();
  assert.match(controller.error!, /missing/);
  assert.deepEqual(writes, []);
  owner.store.preparePreview = prepare;
  const accept = transport.acceptTheme;
  transport.acceptTheme = async () => {
    await tick();
    assert.equal(other.store.active.key, b.id);
    throw Error("disk full");
  };
  assert.equal(await controller.accept(), false);
  assert.equal(owner.store.active.key, base);
  // The rejection may reach the owner before the rollback broadcast.
  publish({ ...snapshot().session!, prepared: null });
  const late = await open();
  await tick();
  for (const window of [owner, other, late]) assert.equal(window.store.active.key, base);
  assert.equal(disk.id, base);
  assert.match(controller.error!, /disk full/);
  assert.deepEqual(writes, []);
  transport.acceptTheme = accept;
  assert.equal(await controller.accept(), true);
  assert.deepEqual(writes, [b.id]);

  const next = await setup();
  const pending = Promise.withResolvers<void>();
  next.owner.store.preparePreview = async () => { await pending.promise; return prepare(c, new AbortController().signal); };
  next.controller.highlight(c);
  const saving = next.controller.accept();
  await next.controller.cancel();
  pending.resolve();
  await saving;
  assert.deepEqual(next.writes, []);
});

test("the frame can change without moving the system slot or putting preview IDs in the startup cache", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, controller, writes } = await setup();
  const values = {
    "oxbow.theme.dark": base, "oxbow.theme.light": "github/light", "oxbow.theme.detectSystem": true,
    "oxbow.theme.manual": "ayu/dark",
  };
  const get = (key: keyof typeof values) => values[key];
  const media = {
    matches: true,
    addEventListener(_name: string, handler: (event: { matches: boolean }) => void) { changed = handler; },
  };
  let changed!: (event: { matches: boolean }) => void;
  let cache = "";
  let cacheWrites = 0;
  const root = { dataset: {}, style: { getPropertyValue: () => "", setProperty() {}, removeProperty() {} } };
  const view = Function("$", "prefs", "themeStore", "LOOK_KEYS", "THEME_SLOTS", "writeLookCache", "matchMedia",
    "document", "codeThemeSetting", "resolveCodeTheme", "themeVariables", "untrack", "SvelteSet", "fontStack",
    compile("prefs", "{ followLook, effectiveCodeTheme, activeCodeThemeSetting, diffSyntaxTheme }"))(
    runtime, { loaded: true, get, committedLook: get }, owner.store, LOOK_KEYS, THEME_SLOTS,
    (read: Parameters<typeof writeLookCache>[0]) => writeLookCache(read, {
      getItem: () => cache, setItem: (_key, value) => { cache = value; cacheWrites++; },
    }), () => media, { documentElement: root }, codeThemeSetting, resolveCodeTheme, themeVariables,
    runtime.untrack, SvelteSet, () => "",
  );
  view.followLook();
  runtime.flush();
  assert.equal(JSON.parse(cache)["oxbow.theme.dark"], base);
  controller.highlight(b);
  t.mock.timers.tick(200);
  await tick();
  media.matches = false;
  changed(media);
  runtime.flush();
  assert.equal(view.activeCodeThemeSetting(), "oxbow.theme.dark");
  assert.equal(view.effectiveCodeTheme().id, b.id);
  assert.equal(view.diffSyntaxTheme(), b.id);
  controller.highlight(c);
  t.mock.timers.tick(199);
  await tick();
  assert.equal(view.effectiveCodeTheme().id, b.id);
  assert.equal(cacheWrites, 1);
  assert.equal(cache.includes(b.id), false);
  assert.equal(cache.includes(c.id), false);
  media.matches = true;
  changed(media);
  await controller.cancel();
  runtime.flush();
  assert.equal(view.effectiveCodeTheme().id, base);
  assert.equal(view.diffSyntaxTheme(), base);
  assert.deepEqual(writes, []);
});

test("the owner cannot confirm a palette rejected by the syntax worker", async () => {
  const { controller, owner, other, writes } = await setup();
  const show = owner.store.showPreview.bind(owner.store);
  owner.store.showPreview = (loaded: unknown) => {
    if (loaded) throw Error("Syntax palette too large");
    show(loaded);
  };
  controller.highlight(b);
  assert.equal(await controller.accept(), false);
  assert.match(controller.error!, /palette too large/);
  assert.deepEqual(writes, []);
  assert.deepEqual(other.keys, [base]);
});

test("candidate confirmation shares the reserved sequence and cannot fall through to accept_theme", async () => {
  const { controller, writes, snapshot, other } = await setup();
  const calls: number[][] = [];
  controller.highlight(b, async (id, sequence) => {
    calls.push([id, sequence]);
    return c;
  });
  assert.equal(await controller.ready(), true);
  await tick();
  assert.equal(other.store.active.key, c.id);
  assert.equal(await controller.accept(), false);
  assert.equal(await controller.accept(async (id, sequence) => {
    calls.push([id, sequence]);
    assert.deepEqual(snapshot().session?.prepared, c);
  }), true);
  assert.deepEqual(calls, [[7, 1], [7, 1]]);
  assert.deepEqual(writes, []);
});

test("cancelling an update stops preparation before the backend closes the session", async () => {
  const { controller, transport, writes, owner, other } = await setup();
  const closed = Promise.withResolvers<void>();
  const cancel = transport.cancelThemePreview;
  transport.cancelThemePreview = async () => { await closed.promise; return cancel(); };
  const load = Promise.withResolvers<PreviewChoice>();
  const inspecting = Promise.withResolvers<AbortSignal>();
  controller.highlight(b, async (_, __, signal) => {
    inspecting.resolve(signal);
    return load.promise;
  });
  const ready = controller.ready();
  const signal = await inspecting.promise;
  const closing = controller.cancel();
  assert.ok(signal.aborted);
  load.resolve(c);
  assert.equal(await ready, false);
  assert.ok(controller.session);
  assert.equal(controller.error, undefined);
  for (const window of [owner, other]) assert.equal(window.store.active.key, base);
  closed.resolve();
  await closing;
  assert.equal(controller.session, null);
  assert.deepEqual(writes, []);
});

test("cancel while inspecting a candidate discards late package data in all windows", async () => {
  const { controller, writes, owner, other } = await setup();
  const load = Promise.withResolvers<PreviewChoice>();
  controller.highlight(b, () => load.promise);
  const ready = controller.ready();
  await tick();
  await controller.cancel();
  load.resolve(c);
  assert.equal(await ready, false);
  assert.equal(await controller.accept(async () => { throw Error("unexpected install"); }), false);
  for (const window of [owner, other]) assert.equal(window.store.active.key, base);
  assert.deepEqual(writes, []);
});

test("failed package preview rolls back both windows, Retry and declining confirmation keep settings intact", async () => {
  const { controller, owner, other, writes, disk } = await setup();
  controller.highlight(b, async () => b);
  assert.equal(await controller.ready(), true);
  await tick();
  controller.highlight(c, async () => { throw Error("offline"); });
  assert.equal(await controller.ready(), false);
  assert.match(controller.error!, /offline/);
  await tick();
  for (const window of [owner, other]) assert.equal(window.store.active.key, base);
  controller.highlight(c, async () => c);
  assert.equal(await controller.ready(), true);
  await tick();
  for (const window of [owner, other]) assert.equal(window.store.active.key, c.id);
  await controller.cancel();
  for (const window of [owner, other]) assert.equal(window.store.active.key, base);
  assert.deepEqual(writes, []);
  assert.equal(disk.id, base);
});

test("double Enter cannot install twice while the session-ended broadcast is pending", async () => {
  const { controller, writes, publish } = await setup();
  controller.highlight(c, async () => c);
  assert.equal(await controller.ready(), true);
  const install = async () => { writes.push(c.id); };
  assert.deepEqual(await Promise.all([controller.accept(install), controller.accept(install)]), [true, false]);
  assert.equal(await controller.accept(install), false);
  assert.deepEqual(writes, [c.id]);
  publish(null);
  assert.equal(controller.accepting, false);
});
