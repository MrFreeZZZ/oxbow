import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as ts from "./transpile.ts";
import { tick } from "./favoritesFixture.ts";
import type { CommitDetail, DiffPage } from "../src/lib/types.ts";
import type { commitChanges } from "../src/lib/commitChanges.svelte.ts";

function loader() {
  const url = new URL("../src/lib/commitChanges.svelte.ts", import.meta.url);
  assert.ok(fs.existsSync(url), "History and Favorites share the paged commit reader");
  const source = fs.readFileSync(url, "utf8").replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const code = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022 }), {
    filename: "commitChanges.svelte.js", generate: "client",
  }).js.code.replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  return Function("$", "untrack", "diffSettings", "stopped", code + "; return commitChanges;")(
    runtime, runtime.untrack, String, (err: unknown) => err === "stopped") as typeof commitChanges;
}

const file = (path: string, additions = 0) => ({ path, additions, deletions: 1 });
const page = (path: string, next: number | null) =>
  ({ diffs: [{ file: file(path, 7) }], next, files: 2 }) as DiffPage;

test("History restores its file tab before the shared reader requests a diff", () => {
  const source = fs.readFileSync(new URL("../src/lib/CommitPanel.svelte", import.meta.url), "utf8");
  const restore = source.indexOf("const saved = restoreFile");
  const read = source.indexOf("const changes = commitChanges(");
  assert.ok(restore >= 0 && restore < read, "Back should not request All Changes before the saved file");
});

function panel(instance = "history", deferDetail = false) {
  const create = loader();
  const id = runtime.state("a");
  const active = runtime.state(true);
  const version = runtime.state(0);
  const quick: { resolve: () => void; reject: (error: string) => void }[] = [];
  const pages: { from: number; lane: string | null; resolve: (p: DiffPage) => void; reject: (error: string) => void }[] = [];
  const counts: number[] = [];
  const cancelled: string[] = [];
  let changes!: ReturnType<typeof create>;
  const stop = runtime.effect_root(() => {
    changes = create({
      commitDetail: async (id, fast, _lane, from = 0) => {
        if (fast && deferDetail) {
          const wait = Promise.withResolvers<void>();
          quick.push(wait);
          await wait.promise;
        }
        if (!fast) counts.push(from);
        return { id, files: id === "empty" ? [] : [file("one"), file("two", 10)],
          counted: !fast, countedFrom: from } as CommitDetail;
      },
      commitDiff: async () => assert.fail(),
      commitDiffPage: async (_id, from, lines, _whole, lane = null) => {
        assert.equal(lines, 4000);
        const pending = Promise.withResolvers<DiffPage>();
        pages.push({ from, lane, resolve: pending.resolve, reject: pending.reject });
        return pending.promise;
      },
      stopReads: async lanes => { cancelled.push(...lanes); },
    }, instance, {
      get id() { return runtime.get(id); }, repo: "atlas", tab: null, whole: false, ignoring: false,
      get showDetails() { return runtime.get(active); }, get version() { return runtime.get(version); },
    });
  });
  runtime.flush();
  return { changes, pages, counts, cancelled, quick, stop,
    reload() { runtime.set(version, runtime.get(version) + 1); runtime.flush(); },
    select(value: string) { runtime.set(id, value); runtime.flush(); },
    hide() { runtime.set(active, false); runtime.flush(); } };
}

test("quick detail and diff failures survive the other lane and clear only on their own retry", async t => {
  const p = panel("favorites", true);
  t.after(p.stop);
  p.pages[0].reject("page failed");
  await tick();
  assert.equal(p.changes.error, "page failed");
  p.quick[0].resolve();
  await tick();
  assert.equal(p.changes.detail?.files.length, 2);
  assert.equal(p.changes.error, "page failed");
  p.reload();
  p.quick[1].reject("metadata failed");
  p.pages[1].reject("retry failed");
  await tick();
  assert.match(p.changes.error!, /metadata failed/);
  assert.match(p.changes.error!, /retry failed/);
  p.reload();
  p.pages[2].resolve(page("one", null));
  await tick();
  assert.equal(p.changes.error, "metadata failed");
  p.quick[2].resolve();
  await tick();
  assert.equal(p.changes.error, null);
});

test("later page failure stays visible after quick detail and can retry the same cursor", async t => {
  const p = panel("favorites", true);
  t.after(p.stop);
  p.pages[0].resolve(page("one", 4));
  await tick();
  p.changes.loadMore();
  p.pages[1].reject("later failed");
  await tick();
  p.quick[0].resolve();
  await tick();
  assert.equal(p.changes.error, "later failed");
  assert.equal(p.changes.diffs.length, 1);
  p.changes.loadMore();
  assert.equal(p.pages[2].from, 4);
  p.pages[2].resolve(page("two", null));
  await tick();
  assert.equal(p.changes.diffs.length, 2);
  assert.equal(p.changes.error, null);
});

test("failed, cancelled and late reads never leak into a new target", async t => {
  const p = panel("favorites", true);
  t.after(p.stop);
  p.quick[0].reject("detail failed");
  await tick();
  p.pages[0].resolve(page("one", null));
  await tick();
  assert.equal(p.changes.error, "detail failed");
  p.reload();
  p.select("b");
  p.quick[1].reject("old detail");
  p.pages[1].reject("old page");
  p.quick[2].reject("stopped");
  p.pages[2].reject("stopped");
  await tick();
  assert.equal(p.changes.error, null);
});

test("Favorites uses one search query for diff highlighting and one context handler across the related row", () => {
  const component = (name: string) => fs.readFileSync(new URL(`../src/lib/favorites/${name}.svelte`, import.meta.url), "utf8");
  assert.match(component("FavoritesView"), /<FavoriteDetail[^>]*find=\{filters.query/);
  assert.match(component("FavoriteDetail"), /<FavoriteCommit[^>]*\{find\}/);
  assert.match(component("FavoriteCommit"), /<CommitChanges[^>]*\{find\}/);
  assert.match(component("FavoriteCommit"), /matchCase=\{false\}/, "the Favorites query ignores case");
  const history = component("FavoriteHistory");
  assert.match(history, /<div class="related"[^>]*oncontextmenu=/);
  assert.equal(history.match(/oncontextmenu=/g)?.length, 1);
});

test("History and Favorites count the unpaged files once, continue at next and cancel separately", async t => {
  const a = panel(), b = panel("favorites");
  t.after(a.stop);
  t.after(b.stop);
  await tick();
  assert.notEqual(a.pages[0].lane, b.pages[0].lane);
  assert.equal(a.changes.detail?.id, "a");
  assert.deepEqual(a.counts, []);
  a.pages[0].resolve(page("one", 3));
  await tick();
  assert.deepEqual(a.counts, [1]);
  assert.deepEqual(a.changes.totals, { add: 17, del: 2 });
  a.changes.loadMore();
  a.changes.loadMore();
  assert.deepEqual(a.pages.map(p => p.from), [0, 3]);
  a.pages[1].resolve(page("two", null));
  await tick();
  assert.equal(a.changes.diffs.length, 2);
  a.hide();
  assert.equal(a.changes.diffs.length, 0);
  assert.equal(a.changes.detail?.files.length, 2);
  assert.ok(a.cancelled.includes(a.pages[0].lane!));
  assert.ok(!a.cancelled.includes(b.pages[0].lane!));
});

test("late pages cannot replace another commit or resurrect an empty commit after A → B → A", async t => {
  const p = panel();
  t.after(p.stop);
  p.select("empty");
  p.pages[1].resolve({ diffs: [], next: null, files: 0 });
  await tick();
  assert.deepEqual(p.changes.totals, { add: 0, del: 0 });
  assert.equal(p.changes.diffs.length, 0);
  p.select("a");
  p.pages[2].resolve(page("one", 1));
  p.pages[0].resolve(page("old", null));
  await tick();
  assert.deepEqual(p.changes.diffs.map(d => d.file.path), ["one"]);
  assert.deepEqual(p.counts, [0, 1]);
});

test("card fold overrides survive a return by OID, separate tabs and late pages", async () => {
  const { favoriteDisplay } = await import("../src/lib/favorites/detail.ts");
  const displays = new Map();
  const a = favoriteDisplay(displays, "a", false);
  a.folds.set("one", true);
  a.folds.set("two", true);
  a.folds.set("two", false);
  a.whole = true;
  a.scroll = 500;
  assert.equal(favoriteDisplay(displays, "b", false).folds.size, 0);
  assert.equal(favoriteDisplay(new Map(), "a", false).scroll, 0);
  const restored = favoriteDisplay(displays, "a", false);
  assert.deepEqual([...restored.folds], [["one", true], ["two", false]]);
  assert.equal(restored.whole, true);
  assert.equal(restored.scroll, 500);
});

test("note shortcuts let the IME handle Enter and Escape including WebKit's final key", async () => {
  const { favoriteNoteKey } = await import("../src/lib/shortcuts.ts");
  const event = { key: "Enter", metaKey: true } as KeyboardEvent;
  assert.equal(favoriteNoteKey(event, false, true), "save");
  assert.equal(favoriteNoteKey({ key: "Enter", ctrlKey: true } as KeyboardEvent, false, false), "save");
  assert.equal(favoriteNoteKey({ key: "Escape" } as KeyboardEvent, false), "cancel");
  for (const key of ["Enter", "Escape"]) {
    assert.equal(favoriteNoteKey({ ...event, key }, true), null);
    assert.equal(favoriteNoteKey({ ...event, key, keyCode: 229 }, false), null);
    assert.equal(favoriteNoteKey({ ...event, key, isComposing: true }, false), null);
  }
  assert.equal(favoriteNoteKey({ key: "Enter" } as KeyboardEvent, false), null);
});

test("restoring a paged diff never lands on an intermediate bottom that would anchor later pages", async () => {
  const { restoreFavoriteScroll } = await import("../src/lib/favorites/detail.ts");
  const node = { scrollHeight: 42000, clientHeight: 600, scrollTop: 0 };
  assert.equal(restoreFavoriteScroll(node, 73000), false);
  assert.equal(node.scrollTop, 0);
  node.scrollHeight = 114930;
  assert.equal(restoreFavoriteScroll(node, 73000), true);
  assert.equal(node.scrollTop, 73000);
  node.clientHeight = 0;
  assert.equal(restoreFavoriteScroll(node, 0), false);
  assert.equal(node.scrollTop, 73000);
});
