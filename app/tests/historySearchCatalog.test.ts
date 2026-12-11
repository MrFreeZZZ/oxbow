import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";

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
