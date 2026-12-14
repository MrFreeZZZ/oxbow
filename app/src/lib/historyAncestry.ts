import type { History, HistoryRow } from "./types";

/** The commits at `starts` and every commit before them, as far as History has loaded. */
export function reachable(history: History, starts: string[]): Set<string> {
  const byId = new Map(history.rows.map((r) => [r.id, r]));
  return reachableRows(byId, starts);
}

function reachableRows(byId: ReadonlyMap<string, HistoryRow>, starts: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.parents ?? []));
  }
  return seen;
}

/** `id` and every commit before it. */
export const ancestors = (history: History, id: string | null) => reachable(history, id ? [id] : []);

/** The format-patch range and its estimated non-merge count in the loaded history. */
export function patchRange(rows: ReadonlyMap<string, HistoryRow>, older: HistoryRow, newer: HistoryRow) {
  const since = older.parents[0];
  if (!since) return null;
  const after = reachableRows(rows, [newer.id]);
  if (!after.has(older.id)) return null;
  const before = reachableRows(rows, [since]);
  let count = 0;
  for (const id of after) {
    if (!before.has(id) && (rows.get(id)?.parents.length ?? 1) < 2) count++;
  }
  return { since, count };
}
