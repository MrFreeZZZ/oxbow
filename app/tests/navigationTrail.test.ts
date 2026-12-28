import { newFavoritePosition } from "../src/lib/favorites/selectors.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  historyPosition, historyScrollTop, moveToPlace, newNavigationTrail, recordPlace, resetNavigationTrail,
  type HistoryPosition, type Place,
} from "../src/lib/backStack.ts";

const history = (commit: string, scroll: HistoryPosition | null = null): Place => ({ view: "history", commit, scroll });
const file: Place = { view: "file", path: "a.txt", base: null, commit: "visible", mode: "changes", at: null, line: null };

function navigation() {
  const state = newNavigationTrail();
  const warnings: string[] = [];
  const frames: (() => boolean)[] = [];
  let shown: Place | null = null;
  const graph = {
    load: (_id: string): boolean | Promise<boolean> => true,
    current: () => true,
    missing: (id: string) => { warnings.push(id); },
    show: (place: Place, current: () => boolean) => {
      shown = place;
      frames.push(current);
      recordPlace(state, place);
    },
  };
  return { state, warnings, frames, graph, shown: () => shown };
}

test("Back and Forward keep each History stop's top row and pixel offset", () => {
  const { state, graph, shown } = navigation();
  const rows = ["head", "visible", "selected", "old"].map((id) => ({ id }));
  recordPlace(state, history("selected"));
  state.scroll = historyPosition(rows, 54, 44, 4);
  recordPlace(state, file);
  recordPlace(state, history("head"));
  state.scroll = historyPosition(rows, 0, 44, 4);

  const before = state.scroll;
  moveToPlace(state, 0, graph);
  const place = shown();
  assert.deepEqual(place, history("selected", { id: "visible", offset: -6 }));
  assert.ok(place?.view === "history" && place.scroll);
  assert.equal(historyScrollTop(place.scroll, 1, 44, 4), 54);
  const updated = [{ id: "newer" }, { id: "new" }, ...rows];
  const index = updated.findIndex((r) => r.id === place.scroll?.id);
  assert.equal(historyScrollTop(place.scroll, index, 44, 4), 142);
  const clipped = historyPosition(rows, 90, 44, 4)!;
  const compactTop = historyScrollTop(clipped, 1, 28, 4)!;
  assert.equal(historyPosition(rows, compactTop, 28, 4)?.id, "visible");
  assert.deepEqual(historyPosition(updated, 142, 44, 4), place.scroll);
  assert.equal(historyScrollTop(place.scroll, undefined, 44, 4), null);
  moveToPlace(state, 2, graph);
  assert.deepEqual(shown(), history("head", before));
});

for (const direction of ["Back", "Forward"]) {
  test(`${direction} to a commit removed by a rewrite keeps the current screen and trail`, async () => {
    const { state, graph, shown, warnings } = navigation();
    if (direction === "Back") {
      recordPlace(state, history("rewritten"));
      recordPlace(state, file);
    } else {
      recordPlace(state, file);
      recordPlace(state, history("rewritten"));
      moveToPlace(state, 0, graph);
    }
    const trail = state.trail;
    const screen = shown();
    moveToPlace(state, direction === "Back" ? 0 : 1, {
      ...graph,
      load: async () => false,
    });
    assert.equal(state.trail, trail);
    await Promise.resolve();
    assert.equal(state.trail, trail);
    assert.equal(shown(), screen);
    assert.deepEqual(warnings, ["rewritten"]);
  });
}

test("the current History stop is saved at the moment the destination finishes loading", async () => {
  const { state, graph, shown } = navigation();
  recordPlace(state, history("older"));
  recordPlace(state, file);
  recordPlace(state, history("newer"));
  let finish!: (loaded: boolean) => void;
  const load = new Promise<boolean>((resolve) => { finish = resolve; });
  moveToPlace(state, 0, { ...graph, load: () => load });
  assert.equal(state.trail.at, 2);
  assert.equal(shown(), null);
  state.scroll = { id: "latest-visible", offset: -12 };
  finish(true);
  await load;
  assert.equal(state.trail.at, 0);
  assert.deepEqual(shown(), history("older"));
  assert.deepEqual(state.trail.places[2], history("newer", { id: "latest-visible", offset: -12 }));
});

test("a delayed load cannot replace a newer transition or warn after a repository switch", async () => {
  const { state, graph, shown, warnings, frames } = navigation();
  recordPlace(state, history("older"));
  recordPlace(state, file);
  recordPlace(state, history("newer"));
  let finish!: (loaded: boolean) => void;
  const load = new Promise<boolean>((resolve) => { finish = resolve; });
  moveToPlace(state, 0, { ...graph, load: () => load });
  assert.equal(state.trail.at, 2);
  moveToPlace(state, 1, graph);
  finish(true);
  await load;
  assert.equal(state.trail.at, 1);
  assert.deepEqual(shown(), file);

  moveToPlace(state, 0, graph);
  assert.equal(frames.at(-1)?.(), true);
  moveToPlace(state, 2, { ...graph, load: async () => false });
  resetNavigationTrail(state);
  recordPlace(state, history("older"));
  await Promise.resolve();
  assert.deepEqual(warnings, []);
  assert.equal(frames.at(-1)?.(), false);
  assert.deepEqual(state.trail, { at: 0, places: [history("older")] });
});

test("Favorites retains one return point across History, Forward and File History", () => {
  const { state, graph, shown } = navigation();
  const favorite: Place = { view: "favorites", position: { ...newFavoritePosition(), id: "two" } };
  recordPlace(state, { view: "favorites", position: { ...newFavoritePosition(), id: "one" } });
  recordPlace(state, favorite);
  recordPlace(state, history("tip"));
  moveToPlace(state, 0, graph);
  assert.deepEqual(shown(), favorite);
  moveToPlace(state, 1, graph);
  assert.deepEqual(shown(), history("tip"));
  moveToPlace(state, 0, graph);
  recordPlace(state, file);
  moveToPlace(state, 0, graph);
  assert.deepEqual(shown(), favorite);
  assert.equal(state.trail.places.length, 2);
});

test("an older Back request cannot leave a newly selected favorite", async () => {
  const { state, graph, shown } = navigation();
  const original = { ...newFavoritePosition(), id: "original", scroll: 408, filters: { query: "saved" } };
  recordPlace(state, history("older"));
  recordPlace(state, { view: "favorites", position: original });
  const pending = Promise.withResolvers<boolean>();
  moveToPlace(state, 0, { ...graph, load: () => pending.promise });
  const next = { ...original, id: "new" };
  recordPlace(state, { view: "favorites", position: next });
  pending.resolve(true);
  await Promise.resolve();
  assert.equal(shown(), null);
  recordPlace(state, file);
  recordPlace(state, { view: "favorites", position: newFavoritePosition() });
  moveToPlace(state, 1, graph);
  assert.deepEqual(shown(), { view: "favorites", position: next });
});

test("a linked tip must still belong to the same tracking pair before a History jump", async () => {
  const { refs, local } = await import("./favoritesFixture.ts");
  const { favoriteIndex } = await import("../src/lib/favorites/model.ts");
  const { linkedBranch } = await import("../src/lib/favorites/detail.ts");
  const state = navigation();
  const favorite: Place = { view: "favorites", position: { ...newFavoritePosition(), id: local.id, detail: true, detailScroll: 517 } };
  recordPlace(state.state, favorite);
  const linked = () => linkedBranch(local.key, refs, favoriteIndex([local], refs));
  assert.equal(linked()?.target, "b".repeat(40));
  const renamed = [refs[0], { ...refs[1], name: "origin/a" }];
  assert.equal(linkedBranch(local.key, renamed, favoriteIndex([local], renamed)), undefined);
  recordPlace(state.state, history(linked()!.target));
  moveToPlace(state.state, 0, state.graph);
  assert.deepEqual(state.shown(), favorite);
});
