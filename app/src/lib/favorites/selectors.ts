import type { FavoriteEntry, FavoriteFact, FavoriteKey, FavoriteSort } from "../types";
import { nextSidebarLimit, SIDEBAR_INITIAL_LIMIT } from "../sidebarLists.ts";
import { keyOf } from "./model.ts";

export type { FavoriteFact } from "../types";

export interface FavoriteFilters {
  kind?: FavoriteKey["kind"] | "all";
  query?: string;
  withNotes?: boolean;
  unavailable?: boolean;
  sort?: FavoriteSort;
}

export type Row = FavoriteEntry & { removed?: boolean };

function name(entry: FavoriteEntry, fact?: FavoriteFact) {
  return entry.key.kind === "file" ? entry.key.path : fact?.label ?? entry.label;
}

function matches(entry: FavoriteEntry, fact: FavoriteFact | undefined, query: string) {
  const { key } = entry;
  if (key.kind === "commit" && key.oid.startsWith(query)) return true;
  const fields = [name(entry, fact), entry.note, fact?.author ?? entry.author];
  if (key.kind === "branch") fields.push(key.ref, fact?.upstream);
  return fields.some(field => field?.toLowerCase().includes(query));
}

/** Facts are indexed by entry ID. Relinking keeps that ID but invalidates the old key. */
export function selectFavorites(
  entries: readonly Row[],
  facts: ReadonlyMap<string, FavoriteFact>,
  filters: FavoriteFilters,
) {
  const groups: Record<FavoriteKey["kind"], Row[]> = { commit: [], branch: [], file: [] };
  const query = filters.query?.trim().toLowerCase();
  const current = new Map<string, FavoriteFact>();
  let total = 0, matchCount = 0, unavailableCount = 0;
  for (const entry of entries) {
    const { id, key } = entry;
    if (entry.removed) {
      groups[key.kind].push(entry);
      continue;
    }
    total++;
    if (filters.kind && filters.kind !== "all" && filters.kind !== key.kind) continue;
    if (filters.withNotes && !entry.note.trim()) continue;
    const candidate = facts.get(id);
    const fact = candidate && keyOf(candidate.key) === keyOf(key) ? candidate : undefined;
    if (query && !matches(entry, fact, query)) continue;
    const unavailable = fact?.status === "missing" || fact?.status === "outsideHistory";
    if (unavailable) unavailableCount++;
    if (filters.unavailable && !unavailable) continue;
    if (fact) current.set(id, fact);
    groups[key.kind].push(entry);
    matchCount++;
  }

  // Only a commit's date stays valid across changes to HEAD and branch tips.
  function time(entry: FavoriteEntry) {
    return current.get(entry.id)?.commitTime ?? (entry.key.kind === "commit" ? entry.commitTime : undefined) ?? -Infinity;
  }

  function compare(a: Row, b: Row) {
    if (a.removed || b.removed) return Number(!!b.removed) - Number(!!a.removed);
    if (filters.sort === "name") {
      const order = name(a, current.get(a.id)).localeCompare(name(b, current.get(b.id)));
      if (order) return order;
    }
    if (filters.sort === "commitDate") {
      const order = time(b) - time(a);
      if (order) return order;
    }
    if (a.addedOrder !== b.addedOrder) return b.addedOrder - a.addedOrder;
    const left = keyOf(a.key), right = keyOf(b.key);
    return left < right ? -1 : left > right ? 1 : 0;
  }

  for (const group of Object.values(groups)) group.sort(compare);
  return { groups, total, matchCount, unavailableCount };
}

export function favoriteCount({ total, matchCount }: { total: number; matchCount: number }) {
  const count = matchCount === total ? total : `${matchCount} of ${total}`;
  return `${count} ${total === 1 ? "item" : "items"}`;
}

export type Kind = FavoriteKey["kind"];
export const kinds = ["commit", "branch", "file"] as const;

/** Transient state lives in one open repository tab. The clone owns sort and collapsed groups. */
export function newFavoritePosition() {
  return {
    id: null as string | null, filters: {} as FavoriteFilters,
    limits: { commit: SIDEBAR_INITIAL_LIMIT, branch: SIDEBAR_INITIAL_LIMIT, file: SIDEBAR_INITIAL_LIMIT },
    folders: [] as string[], order: [] as string[], scroll: 0, detail: false, detailScroll: 0,
  };
}

export type FavoritePosition = ReturnType<typeof newFavoritePosition>;

export function favoritePage<T extends { id: string; removed?: boolean }>(
  rows: readonly T[], selected: string | null, limit: number,
) {
  const saved = rows.filter(r => !r.removed);
  const total = saved.length;
  const next = nextSidebarLimit(limit, total);
  const added = saved.slice(limit, next).filter(r => r.id !== selected);
  const visible = [...rows.filter(r => r.removed), ...saved.slice(0, limit)];
  const pinned = selected ? saved.findIndex(r => r.id === selected) : -1;
  if (pinned >= limit) visible.push(saved[pinned]);
  return { visible, next, total, more: added.length, firstAdded: added[0]?.id };
}

/** A deleted row may have lost several neighbours in the same update. */
export function favoriteSelection(id: string | null, before: readonly string[], after: readonly string[]) {
  if (id && after.includes(id)) return id;
  const index = id ? before.indexOf(id) : -1;
  if (index >= 0) {
    const visible = new Set(after);
    for (let i = index + 1; i < before.length; i++) if (visible.has(before[i])) return before[i];
    for (let i = index - 1; i >= 0; i--) if (visible.has(before[i])) return before[i];
  }
  return after[0] ?? null;
}

export function revealFavorite(
  id: string, entries: readonly Row[], facts: ReadonlyMap<string, FavoriteFact>, filters: FavoriteFilters,
) {
  const entry = entries.find(e => e.id === id);
  if (!entry || entry.removed) return filters;
  const next = { ...filters };
  if (next.kind && next.kind !== entry.key.kind) next.kind = "all";
  if (next.query && !selectFavorites([entry], facts, { query: next.query }).matchCount) next.query = "";
  if (next.withNotes && !entry.note.trim()) next.withNotes = false;
  if (next.unavailable && !selectFavorites([entry], facts, {}).unavailableCount) next.unavailable = false;
  return next;
}

/** Never move the trail on a failed or superseded read. */
export async function showFavoriteCommit(oid: string, graph: {
  load: (id: string) => Promise<boolean>;
  current: () => boolean;
  present: (id: string) => boolean;
  pick: (id: string) => void;
}) {
  const found = await graph.load(oid).catch(() => false);
  if (!graph.current()) return "stale";
  if (!found || !graph.present(oid)) return "failed";
  graph.pick(oid);
  return "shown";
}

export function favoriteRow(entry: Row, candidate?: FavoriteFact) {
  const { key } = entry;
  const fact = !entry.removed && candidate && keyOf(candidate.key) === keyOf(key) ? candidate : undefined;
  const reason = entry.removed ? "Removed in another tab"
    : fact?.status === "outsideHistory" ? "Not in current history"
    : fact?.status !== "missing" ? ""
    : key.kind === "commit" ? "Commit not found"
    : key.kind === "branch" ? "Deleted branch" : "Not on current branch";
  const title = key.kind === "branch" ? key.ref.replace(/^refs\/(heads|remotes)\//, "") : name(entry, fact);
  return { ...entry, fact, reason, title };
}

export type FavoriteRow = ReturnType<typeof favoriteRow>;

export function firstFavorite(rows: readonly FavoriteRow[], collapsed: readonly Kind[]) {
  return rows.find(row => row.fact?.status === "available" && !collapsed.includes(row.key.kind))?.id ?? rows[0]?.id ?? null;
}
