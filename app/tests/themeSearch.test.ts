import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { candidateRows, type CandidatePackage } from "../src/lib/themeImport.ts";
import type { ThemeSearchId, ThemeSearchPage } from "../src/lib/api.ts";
import type { ThemeSearch } from "../src/lib/themeSearch.svelte.ts";

const source = readFileSync(new URL("../src/lib/themeSearch.svelte.ts", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "").replace(/^export /gm, "");
const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
const compiled = compileModule(js, { filename: "themeSearch.svelte.js", generate: "client" }).js.code;
const Search: typeof ThemeSearch = Function("$", "candidateRows", compiled.replace(/^import .*$/gm, "") + ";return ThemeSearch")(runtime, candidateRows);
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function page(requestId: ThemeSearchId, offset = 0, key = "duo"): ThemeSearchPage {
  const pkg: CandidatePackage = {
    key, name: key, displayName: "Duo", source: "openvsx", publisher: "Night", version: "2.0.0", warnings: [],
    variants: ["Soft", "Dark"].map(name => ({ variantId: name, name, look: "dark", inferred: false, highContrast: false })),
  };
  return { requestId, offset, totalSize: 2, nextOffset: offset ? null : 1, packageCount: 1, failed: 0,
    packages: [pkg], rows: pkg.variants.map(({ variantId }) => ({ key, variantId })).reverse() };
}

test("only the last query runs after 200ms, late replies after new input and Back are dropped", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: string[] = [];
  const cancelled: number[] = [];
  const late = Promise.withResolvers<void>();
  const search = new Search({
    checkThemeUpdate: async () => { throw Error("unexpected check"); },
    refreshThemePackage: async () => { throw Error("unexpected refresh"); },
    searchThemePackages: async (query, offset, id) => {
      calls.push(query);
      if (query !== "duo") await late.promise;
      return page(id, offset, query);
    },
    cancelThemeSearch: async id => { cancelled.push(id.sequence); },
  });
  assert.deepEqual(calls, []);
  search.start(1, "d");
  t.mock.timers.tick(80);
  search.start(1, "dr");
  t.mock.timers.tick(30);
  search.start(1, "dra");
  t.mock.timers.tick(199);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  search.start(1, "duo");
  t.mock.timers.tick(200);
  await tick();
  late.resolve();
  await tick();
  assert.deepEqual(calls, ["dra", "duo"]);
  assert.deepEqual(search.rows.map(t => [t.packageId, t.variantId]), [["duo", "Dark"], ["duo", "Soft"]]);
  search.start(1, "closing");
  t.mock.timers.tick(200);
  search.close();
  await tick();
  assert.ok(cancelled.includes(3) && cancelled.includes(5));
  assert.deepEqual(search.rows, []);
});

test("Retry uses the same cursor and request, preserves active IDs and appends variants in registry order", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: number[][] = [];
  const search = new Search({
    checkThemeUpdate: async () => { throw Error("unexpected check"); },
    refreshThemePackage: async () => { throw Error("unexpected refresh"); },
    searchThemePackages: async (_, offset, id) => {
      calls.push([id.sequence, offset]);
      if (calls.length === 2) throw Error("offline");
      return page(id, offset, offset ? "another" : "duo");
    },
    cancelThemeSearch: async () => {},
  });
  search.start(1, "duo");
  t.mock.timers.tick(200);
  await tick();
  const soft = search.rows[1];
  await search.more();
  assert.match(search.error!, /offline/);
  assert.equal(search.rows[1], soft);
  await search.more();
  assert.equal(search.error, undefined);
  assert.equal(search.rows[1], soft);
  assert.equal(search.rows.length, 4);
  await search.more();
  assert.deepEqual(calls, [[1, 0], [1, 1], [1, 1]]);
});

test("an empty filtered page still allows loading the next one and selects once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const selected: string[] = [];
  const search = new Search({
    checkThemeUpdate: async () => { throw Error("unexpected check"); },
    refreshThemePackage: async () => { throw Error("unexpected refresh"); },
    searchThemePackages: async (_, offset, id) => offset ? page(id, offset) : { ...page(id), packages: [], rows: [], failed: 1 },
    cancelThemeSearch: async () => {},
  });
  search.start(1, "duo", rows => selected.push(rows[0].name));
  t.mock.timers.tick(200);
  await tick();
  assert.equal(search.next, 1);
  assert.equal(search.failed, 1);
  assert.deepEqual(selected, []);
  await Promise.all([search.more(), search.more()]);
  assert.deepEqual(selected, ["Dark"]);
  assert.equal(search.next, null);
});

test("refreshing an exact second-page result preserves the search and never consults a stale first page", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: number[] = [];
  let look: "dark" | "light" = "dark";
  const search = new Search({
    checkThemeUpdate: async () => { throw Error("unexpected check"); },
    searchThemePackages: async (_, offset, id) => {
      calls.push(offset);
      return page(id, offset, offset ? "duo" : "another");
    },
    cancelThemeSearch: async () => {},
    refreshThemePackage: async (id, key) => {
      const current = page(id, 1, "duo").packages[0];
      return { ...current, key: key + "-new", version: "2.1.0", variants: current.variants.map(t => ({ ...t, look })) };
    },
  });
  search.start(1, "duo");
  t.mock.timers.tick(200);
  await tick();
  await search.more();
  const first = search.rows[0];
  const soft = search.rows.at(-1)!;
  assert.equal(soft.name, "Soft");
  const refreshed = await search.refresh(soft);
  assert.equal(refreshed?.name, "Soft");
  assert.equal(refreshed?.version, "2.1.0");
  assert.equal(refreshed?.packageId, "duo-new");
  assert.equal(search.rows[0], first);
  assert.equal(search.rows.some(t => t.packageId === "duo"), false);
  look = "light";
  assert.equal(await search.refresh(refreshed!), undefined);
  assert.deepEqual(calls, [0, 1]);
});

test("checks are explicit, retry the same installed copy, and never leak a late offer into another page", async () => {
  const calls: [number, string, string][] = [];
  const late = Promise.withResolvers<void>();
  const search = new Search({
    refreshThemePackage: async () => { throw Error("unexpected refresh"); },
    searchThemePackages: async (query, offset, id) => page(id, offset, query),
    cancelThemeSearch: async () => {},
    checkThemeUpdate: async (id, packageId, revision) => {
      calls.push([id.sequence, packageId, revision]);
      if (calls.length === 1) throw Error("offline");
      if (calls.length === 3) return null;
      if (calls.length === 4) await late.promise;
      return page(id).packages[0];
    },
  });
  const [theme] = candidateRows(page({ sessionId: 1, sequence: 0 }, 0, "installed").packages);
  await search.checkUpdate(1, { ...theme, source: "vsix" });
  assert.equal(search.update, undefined);
  assert.deepEqual(calls, []);
  await search.checkUpdate(1, theme);
  assert.match(search.error!, /offline/);
  assert.equal(search.loading, false);
  assert.equal(search.update, undefined);
  await search.checkUpdate(1, theme);
  assert.equal(search.error, undefined);
  assert.equal(search.update?.version, "2.0.0");
  assert.deepEqual(calls, [[1, "installed", "installed"], [2, "installed", "installed"]]);
  await search.checkUpdate(1, theme);
  assert.equal(search.update, null);
  const stale = search.checkUpdate(1, theme);
  assert.equal(search.loading, true);
  search.close();
  late.resolve();
  await stale;
  assert.equal(search.update, undefined);
  assert.equal(search.loading, false);
});
