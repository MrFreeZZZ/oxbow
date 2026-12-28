// Back and Forward, as in a browser or VS Code: the places visited, each a screen with what was
// picked on it, so a step back returns to where you were rather than to the commit graph.

import { comparisonTitle, type CompareLocation } from "./customComparison.ts";
import { browseTitle, type BrowseLocation } from "./browseTree.ts";
import type { FavoritePosition } from "./favorites/selectors";
import type { CiPosition } from "./ci/state.svelte";
import type { FileMode } from "./nav.svelte";
import type { Shown } from "./changesView";
import type { SeriesQuery } from "./series";
import { wordsOf, type ForgeKind } from "./forge.ts";

export type HistoryPosition = { id: string; offset: number; inside?: { key?: string; offset: number } };
export type HistoryFileSelection = { path: string } | { shown: Shown | null; amend: string | null } | { overview: true };
export type HistoryGap = { index: number; height: number };

/** A screen and what was picked on it. */
export type Place =
  /** History: the selected commit, and the first visible row and its offset when you left it. */
  | { view: "history"; commit: string | null; scroll: HistoryPosition | null; file?: HistoryFileSelection | null }
  /** File History: the file, its history base, its selected commit, Changes or Blame, Blame's revision and a line followed. */
  | { view: "file"; path: string; base: string | null; commit: string | null; mode: FileMode; at: { rev: string; path: string } | null; line: number | null }
  | { view: "favorites"; position: FavoritePosition }
  | { view: "stashes"; stash: string | null }
  | { view: "oplog" }
  | { view: "local" }
  | ({ view: "compare" } & CompareLocation)
  | { view: "series"; query: SeriesQuery }
  /** A pull request: of a branch here, or by its number when it is another account's or a fork's;
   *  `forge` "gitlab": the branch's merge request. */
  | { view: "pull"; branch: string; number?: number | null; forge?: ForgeKind }
  | { view: "reviews" }
  | { view: "ci"; label: string; position: CiPosition }
  | { view: "stack"; branch: string | null }
  /** Browse Files at This Commit: the commit, the branch or tag it was opened from, the file shown. */
  | ({ view: "browse" } & BrowseLocation);

export type Trail = { places: Place[]; at: number };

/** How many places are kept; the oldest go first. */
export const LIMIT = 50;

export const emptyTrail = (): Trail => ({ places: [], at: -1 });

/** What makes a place another one: a different screen, file, history base, followed line, branch or range.
 *  The rest (the selected commit, Changes or Blame, the scroll) is how you left it. */
export function placeKey(p: Place): string {
  switch (p.view) {
    case "file":
      return `file\0${p.path}\0${p.base ?? ""}\0${p.line ?? ""}`;
    case "compare":
      return `compare\0${p.base}\0${typeof p.target === "string" ? p.target : "working:" + p.target.scope}`;
    case "series":
      return `series\0${p.query.branch}\0${p.query.old}\0${p.query.new}`;
    case "pull":
      return `pull\0${p.forge ?? "github"}\0${p.number ?? p.branch}`;
    case "stack":
      return `stack\0${p.branch ?? ""}`;
    case "browse":
      return `browse\0${p.rev}\0${p.snapshot ? "snapshot" : (p.origin ?? "commit")}\0${browseTitle(p)}`;
    default:
      return p.view;
  }
}

/** Where you are now. `jump` is a leap to another commit (a search result, a parent, a branch
 *  in the sidebar), which History keeps as a place of its own; a click or an arrow key in the
 *  graph only changes how you leave the place. A new place drops the ones ahead of it. */
export function visit(trail: Trail, place: Place, jump = false): Trail {
  const current = trail.places[trail.at];
  if (current && placeKey(current) === placeKey(place)) {
    const leap = jump && place.view === "history" && current.view === "history" && !!current.commit && !!place.commit && current.commit !== place.commit;
    if (!leap) {
      if (same(current, place)) return trail;
      const places = trail.places.slice();
      places[trail.at] = place;
      return { places, at: trail.at };
    }
  }
  const places = [...trail.places.slice(0, trail.at + 1), place].slice(-LIMIT);
  return { places, at: places.length - 1 };
}

function same(a: Place, b: Place): boolean {
  // Favorites replaces its position on every change. Scrolling must not walk its full ID order.
  if (a.view === "favorites" && b.view === "favorites") return a.position === b.position;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The place you are at, with a change to how you leave it, such as History's scroll. */
export function amend(trail: Trail, change: (p: Place) => Place): Trail {
  const current = trail.places[trail.at];
  if (!current) return trail;
  const places = trail.places.slice();
  places[trail.at] = change(current);
  return { places, at: trail.at };
}

/** A step back or forward, or to any place on the trail. */
export function go(trail: Trail, to: number): Trail | null {
  if (to < 0 || to >= trail.places.length || to === trail.at) return null;
  return { places: trail.places, at: to };
}

export const canBack = (t: Trail) => t.at > 0;
export const canForward = (t: Trail) => t.at < t.places.length - 1;

type NavigationTrail = {
  trail: Trail;
  scroll: HistoryPosition | null;
  /** The visible History position before a commit jump changes the graph. */
  jumping: HistoryPosition | null | undefined;
  revision: number;
};

export function newNavigationTrail(): NavigationTrail {
  return { trail: emptyTrail(), scroll: null, jumping: undefined, revision: 0 };
}

export function resetNavigationTrail(state: NavigationTrail) {
  state.trail = emptyTrail();
  state.scroll = null;
  state.jumping = undefined;
  state.revision++;
}

function saveScroll(state: NavigationTrail, scroll = state.scroll): Trail {
  return amend(state.trail, (place) => place.view === "history" ? { ...place, scroll } : place);
}

export function recordPlace(state: NavigationTrail, place: Place) {
  const current = saveScroll(state, state.jumping);
  const before = current.places[current.at];
  const next = visit(current, place.view === "history" ? { ...place, scroll: state.scroll } : place, state.jumping !== undefined);
  const changedScreen = !before || placeKey(before) !== placeKey(place);
  const changedCommit = before?.view === "history" && place.view === "history" && before.commit !== place.commit;
  const changedFavorite = before?.view === "favorites" && place.view === "favorites" && before.position.id !== place.position.id;
  if (next.at !== current.at || changedScreen || changedCommit || changedFavorite) {
    state.revision++;
  }
  state.trail = next;
  state.jumping = undefined;
}

export function moveToPlace(
  state: NavigationTrail,
  index: number,
  graph: {
    load: (id: string) => boolean | Promise<boolean>;
    current: () => boolean;
    missing: (id: string) => void;
    show: (place: Place, current: () => boolean) => void;
  },
) {
  const target = state.trail.places[index];
  if (!target || index === state.trail.at) return;
  const commit = target.view === "history" ? target.commit : null;
  const revision = ++state.revision;
  const current = () => revision === state.revision && graph.current();

  function finish(loaded: boolean) {
    if (!current()) return;
    if (!loaded && commit) {
      graph.missing(commit);
      return;
    }
    const next = go(saveScroll(state), index);
    if (!next) return;
    const place = next.places[next.at];
    state.trail = next;
    state.jumping = undefined;
    if (place.view === "history") state.scroll = place.scroll;
    graph.show(place, () => revision === state.revision);
  }

  const loaded = commit ? graph.load(commit) : true;
  if (typeof loaded === "boolean") finish(loaded);
  else void loaded.then(finish, () => finish(false));
}

// A layout is immutable until the next history or file-height change. Index both the day
// strips and expanded file blocks once, without attaching metadata to the caller's rows.
const prefixes = new WeakMap<readonly HistoryGap[], number[]>();

function prefix(rows: readonly HistoryGap[]) {
  let sums = prefixes.get(rows);
  if (!sums) {
    sums = [0];
    for (const row of rows) sums.push(sums.at(-1)! + row.height);
    prefixes.set(rows, sums);
  }
  return sums;
}

export function throughRow(rows: readonly HistoryGap[], index: number) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].index <= index) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function historyRowTop(index: number, rowHeight: number, padding: number, gaps: readonly HistoryGap[] = [], headers: readonly HistoryGap[] = []): number {
  return padding + index * rowHeight
    + (gaps.length ? prefix(gaps)[throughRow(gaps, index - 1)] : 0)
    + (headers.length ? prefix(headers)[throughRow(headers, index)] : 0);
}

export function historyIndexAt(top: number, rowHeight: number, padding: number, gaps: readonly HistoryGap[] = [], headers: readonly HistoryGap[] = []): number {
  // Remove expanded file blocks first. A point inside one still belongs to its commit.
  let offset = top - padding;
  if (gaps.length) {
    let low = 0, high = gaps.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const end = historyRowTop(gaps[mid].index, rowHeight, padding, gaps, headers) + rowHeight;
      if (top < end) high = mid;
      else if (top < end + gaps[mid].height) return gaps[mid].index;
      else low = mid + 1;
    }
    offset -= prefix(gaps)[low];
  }
  if (headers.length) {
    const sums = prefix(headers);
    let low = 0, high = headers.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const start = headers[mid].index * rowHeight + sums[mid];
      if (offset < start) high = mid;
      else if (offset < start + headers[mid].height) return headers[mid].index;
      else low = mid + 1;
    }
    offset -= sums[low];
  }
  return Math.max(0, Math.floor(offset / rowHeight));
}

export function historyPosition(rows: readonly { id: string }[], top: number, rowHeight: number, padding: number, gaps: readonly HistoryGap[] = [], key?: { key: string; top: number }, headers: readonly HistoryGap[] = []): HistoryPosition | null {
  const index = historyIndexAt(top, rowHeight, padding, gaps, headers);
  const row = rows[index];
  if (!row) return null;
  const start = historyRowTop(index, rowHeight, padding, gaps, headers);
  if (top >= start + rowHeight && gaps.some((gap) => gap.index === index)) {
    return { id: row.id, offset: key ? key.top - top : 0, inside: { key: key?.key, offset: top - start - rowHeight } };
  }
  return { id: row.id, offset: start - top };
}

export function historyScrollTop(position: HistoryPosition, index: number | undefined, rowHeight: number, padding: number, gaps: readonly HistoryGap[] = [], keyTop?: number, headers: readonly HistoryGap[] = []): number | null {
  if (index === undefined) return null;
  const top = historyRowTop(index, rowHeight, padding, gaps, headers);
  if (position.inside) {
    const gap = gaps.find((gap) => gap.index === index);
    if (!gap || gap.height <= 0) return top;
    return keyTop !== undefined ? keyTop - position.offset : top + rowHeight + Math.min(position.inside.offset, gap.height - 1);
  }
  return Math.max(0, top - Math.max(1 - rowHeight, position.offset));
}

/** The places that led here, oldest first, for the path in the header: a run of places with the
 *  same name shows once, by its latest one, and only the last `count` are kept. */
export function crumbs(trail: Trail, label: (p: Place) => string, count = 3): { label: string; at: number }[] {
  const out: { label: string; at: number }[] = [];
  const here = trail.places[trail.at] ? label(trail.places[trail.at]) : "";
  for (let i = 0; i < trail.at; i++) {
    const name = label(trail.places[i]);
    if (out.length && out[out.length - 1].label === name) out[out.length - 1].at = i;
    else out.push({ label: name, at: i });
  }
  // The place just before is the same screen: the path names it once, as where you are.
  if (out.length && out[out.length - 1].label === here) out.pop();
  return out.slice(-count);
}

/** What a place is called, in the header's path and the list of places. */
export function nameOfPlace(p: Place, pullOf: (branch: string, forge: ForgeKind) => { number: number } | null | undefined): string {
  switch (p.view) {
    case "history":
      return "History";
    case "file":
      return p.line ? `Line ${p.line}` : p.path.slice(p.path.lastIndexOf("/") + 1);
    case "favorites":
      return "Favorites";
    case "stashes":
      return "Stashes";
    case "oplog":
      return "Operation Log";
    case "local":
      return "Local History";
    case "compare":
      return "Compare";
    case "series":
      return "Compare Series";
    case "pull": {
      const forge = p.forge ?? "github";
      const number = p.number ?? pullOf(p.branch, forge)?.number;
      if (number != null) return `${forge === "gitlab" ? "MR" : "PR"} ${wordsOf(forge).mark}${number}`;
      return `${forge === "gitlab" ? "Merge Request" : "Pull Request"} ${p.branch}`;
    }
    case "ci":
      return p.label;
    case "reviews":
      return "Reviews";
    case "stack":
      return "Edit Stack";
    case "browse":
      return browseTitle(p);
  }
}

/** The grey line under a place's name in the list of places. `rowOf` finds a commit of the
 *  history; an Edit Stack of no branch in particular is the checked-out one's, `headBranch`. */
export function detailOfPlace(
  p: Place,
  rowOf: (id: string) => { summary: string; worktree?: unknown } | undefined,
  headBranch: string | null,
): string | undefined {
  switch (p.view) {
    case "favorites":
      return "Commits, branches and files";
    case "history": {
      const row = p.commit ? rowOf(p.commit) : undefined;
      return row ? (row.worktree ? "Uncommitted changes" : row.summary) : undefined;
    }
    case "file":
      return `${p.path} · ${p.base ? `Through ${p.base.slice(0, 7)} · ` : ""}${p.line || p.mode === "blame" ? "Blame" : "Changes"}`;
    case "compare":
      return comparisonTitle(p.base, p.target);
    case "series":
      return p.query.branch;
    case "pull":
      return p.branch;
    case "stack":
      return p.branch ?? headBranch ?? undefined;
    case "browse":
      return p.path ?? rowOf(p.rev)?.summary;
    default:
      return undefined;
  }
}
