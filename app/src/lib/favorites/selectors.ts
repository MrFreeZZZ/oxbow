import type { FavoriteEntry, FavoriteKey, FavoriteSort } from "../types";
import { keyOf } from "./model.ts";

export interface FavoriteFact {
  key: FavoriteKey;
  status: "available" | "outsideHistory" | "missing" | "unknown";
  label?: string;
  author?: string;
  commitTime?: number;
  upstream?: string;
}

export interface FavoriteFilters {
  kind?: FavoriteKey["kind"] | "all";
  query?: string;
  withNotes?: boolean;
  unavailable?: boolean;
  sort?: FavoriteSort;
}

type Row = FavoriteEntry & { removed?: boolean };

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
