import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as ts from "./transpile.ts";

test("History Search releases its catalog when suggestions are unavailable", (t) => {
  const app = readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const searching = app.match(/^  const searching = \$derived\(.*\);$/m)?.[0];
  const catalog = app.slice(
    app.indexOf("  /** Branches, tags and the like named like History's search"),
    app.indexOf("  /** What was picked in Go to Branch"),
  );
  assert.ok(searching && catalog.includes("const searchObjects"));

  const compiled = compileModule(`
    function mount() {
      let history = $state.raw(null);
      let view = $state("history");
      let showConflicts = $state(false);
      let search = $state.raw({ active: false, parsed: { mode: "message", text: "" } });
      const rowsById = $derived(history?.rows);
      ${searching}
      ${catalog}
      $effect.pre(() => { if (searching) render(named); });
      return {
        snapshot: (value) => { history = value; },
        query: (text, mode = "message", active = true) => { search = { active, parsed: { text, mode } }; },
        view: (value) => { view = value; },
      };
    }
  `, { filename: "historySearchCatalog.svelte.js", generate: "client" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "")
    // Inspect the cached signals without getting them, which would recompute a stale value.
    .replace(/return \{\s*snapshot:/, "return { cached: () => [searchObjects.v, named.v], snapshot:");
  let builds = 0;
  const objectsOf = (history: { ref: string }, { rows }: { rows: Map<string, string> }) => {
    builds++;
    return Array.from({ length: 6_000 }, () => ({ ref: history.ref, row: rows.get(history.ref) }));
  };
  const mount = Function("$", "objectsOf", "namedLike", "render", `${compiled}; return mount;`)(
    runtime, objectsOf, (objects: unknown[]) => objects[0], () => {},
  );
  let search!: ReturnType<typeof mount>;
  t.after(runtime.effect_root(() => { search = mount(); }));
  search.snapshot({ ref: "old", rows: new Map([["old", "first page"]]) });
  search.query("a");
  runtime.flush();
  assert.equal(builds, 0);

  search.query("ab");
  runtime.flush();
  const [first] = search.cached();
  assert.equal(first.length, 6_000);
  search.query("abc");
  runtime.flush();
  assert.equal(search.cached()[0], first);
  assert.equal(builds, 1);

  search.query("", "message", false);
  runtime.flush();
  assert.ok(search.cached().every((value: unknown) => value === null), "clearing search releases the catalog after the bar unmounts");
  search.snapshot({ ref: "new", rows: new Map([["new", "older page"]]) });
  runtime.flush();
  assert.equal(builds, 1, "refreshing after search closes must leave the catalog empty");

  for (const disable of [
    () => search.query("a"),
    () => search.query("match", "code"),
    () => search.query("0123456", "sha"),
    () => search.view("stashes"),
  ]) {
    search.query("abc");
    runtime.flush();
    assert.deepEqual(search.cached()[1], { ref: "new", row: "older page" });
    disable();
    runtime.flush();
    assert.ok(search.cached().every((value: unknown) => value === null));
  }
  assert.equal(builds, 5);
});

test("Search and Lens keep full IDs and refuse ambiguous Lens shortcuts", async () => {
  function load(name: string) {
    const source = readFileSync(new URL(`../src/lib/${name}.svelte.ts`, import.meta.url), "utf8")
      .replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
    const compiled = compileModule(js, { filename: name + ".svelte.js", generate: "client" }).js.code;
    return Function("$", "windowApi", compiled.replace(/^import .*$/gm, "") + ";return " + (name === "lens" ? "lens" : "new Search()"))(runtime, {});
  }
  const lens = load("lens");
  const search = load("search");
  for (const width of [40, 64]) {
    const id = "a".repeat(width);
    const rows = [{ id }, { id: "a".repeat(7) + "b".repeat(width - 7) }];
    lens.know({ refs: [], get rows() { throw Error("exact match scanned history"); }, row: () => rows[0] });
    assert.equal(lens.find(id)?.row.id, id);
    lens.know({ refs: [], rows: [...rows, {get id() { throw Error("scanned past ambiguity"); }}], row: () => undefined });
    assert.equal(lens.find(id.slice(0, 7)), null);
    lens.know({ refs: [], rows, row: (oid: string) => rows.find((row) => row.id === oid) });
    assert.equal(lens.find(id)?.row.id, id);
    assert.equal(lens.find(id.slice(0, 7)), null);
    assert.equal(lens.find(id.slice(0, 8))?.row.id, id);
    search.input = "sha:" + id;
    assert.equal(search.looksLikeSha, true);
    await search.run(rows);
    assert.deepEqual([...search.result.hits].map((hit) => hit.id), [id]);
    search.input = "sha:aaaa";
    await search.run(rows);
    assert.equal(search.result.hits.length, 2);
  }
  for (const size of [3, 65]) {
    search.input = "a".repeat(size);
    assert.equal(search.looksLikeSha, false);
    assert.equal(lens.find(search.input), null);
  }
});
