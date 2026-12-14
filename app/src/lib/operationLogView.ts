import type { OpEntry, OperationSource } from "./types";

export type StepTarget = { id: string; after: boolean; later: number };

export function operationName(step: OpEntry) {
  return step.title.match(/^(?:(?:Soft|Mixed|Hard) reset|Check out|(?:Create|Delete) branch|Force push|Pull and push|Stop tracking|\S+)/)?.[0] ?? step.kind;
}

/** Only saved sides belong here. The restore point and the working copy belong to Compare with Now. */
export function operationSources(entry: OpEntry): OperationSource[] {
  const { before, after, headBefore, headAfter, kind } = entry;
  const moved = headBefore.commit !== headAfter.commit;
  const sources: OperationSource[] = [];
  // The "commit" icon is also used for applying patches and rewriting a series.
  const commit = moved && headAfter.commit && kind === "commit" && /^(Commit|Amend)\b/.test(entry.title);
  if (commit) sources.push("commit");
  if (kind === "stage" || kind === "unstage") sources.push("index");
  if (before.worktree !== after.worktree) sources.push("worktree");
  if (before.index && after.index && before.index !== after.index && !sources.includes("index")) sources.push("index");
  if (moved && (!commit || entry.title.startsWith("Amend"))) sources.push("head");
  return sources;
}

/** Only the first step of the original, newest-first log can be undone. */
export function stepTarget(all: readonly OpEntry[], id: string): StepTarget | null {
  const later = all.findIndex(entry => entry.id === id);
  return later < 0 ? null : { id, after: later > 0, later };
}

export function sameTarget(a: StepTarget, b: StepTarget): boolean {
  return a.id === b.id && a.after === b.after && a.later === b.later;
}

/** Even a conflicted index leaves a readable copy of the working files. */
export function savedTree(entry: OpEntry, after: boolean): string {
  return (after ? entry.after : entry.before).worktree;
}

/** From the selected step to the newest one, including steps hidden by filters. */
export function timeline(all: readonly OpEntry[], id: string): OpEntry[] {
  const target = stepTarget(all, id);
  return target ? all.slice(0, target.later + 1).reverse() : [];
}

export function timelinePoints(steps: OpEntry[], expanded: boolean): (OpEntry | number)[] {
  return expanded || steps.length <= 5 ? steps : [steps[0], steps[1], steps.length - 4, ...steps.slice(-2)];
}

export function indexSummary({ before, after }: OpEntry) {
  if (!before.index || !after.index) return "Index unavailable";
  return before.index === after.index ? "Index unchanged" : "Index changed";
}

export type OperationGroup = { key: string; label: string };
export type OperationRow<T> = { key: string; entry: T; group?: OperationGroup };
export type OperationAnchor = { key: string; offset: number; fallback?: string };

const calendar = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

export function dayGroup(time: number, now: number, cache?: Map<number, OperationGroup>): OperationGroup {
  const local = new Date(time * 1000);
  const key = local.setHours(0, 0, 0, 0);
  const known = cache?.get(key);
  if (known) return known;
  const today = new Date(now * 1000);
  const prefix = key === today.setHours(0, 0, 0, 0) ? "Today, "
    : key === today.setDate(today.getDate() - 1) ? "Yesterday, " : "";
  const group = { key: String(key), label: prefix + calendar.format(local) };
  cache?.set(key, group);
  return group;
}

export function snapshotLabel(expires: number, now: number): string {
  if (expires <= now) return "Expired";
  const days = Math.floor((expires - now) / 86400);
  return days ? days + (days === 1 ? " day left" : " days left") : "<1 day left";
}

/** Git can expire snapshot objects before the log drops a step. Re-read at both
 * boundaries, including the last second retained by Oxbow's prepare_restore. */
export function nextOperationUpdate(entries: readonly Pick<OpEntry, "time" | "expires">[], keepDays: number, now: number) {
  let next = new Date(now * 1000).setHours(24, 0, 0, 0) / 1000;
  let refresh = Infinity;
  for (const entry of entries) {
    const last = entry.time + keepDays * 86400;
    if (last >= now) refresh = Math.min(refresh, last + 1);
    const left = entry.expires - now;
    if (left < 0) continue;
    refresh = Math.min(refresh, entry.expires + 1);
    if (left >= 86400) next = Math.min(next, now + left % 86400 + 1);
  }
  return { next: Math.min(next, refresh), refresh };
}

type Positioned<T> = { key: string; top: number; height: number } & (
  | { kind: "group"; group: OperationGroup; first: string; collapsed: boolean }
  | { kind: "entry"; row: OperationRow<T> }
);

export function operationLayout<T>(
  entries: readonly OperationRow<T>[], collapsed: readonly string[], compact: boolean,
  expanded: string | null, detailsHeight: number, tip?: string,
) {
  const rows: Positioned<T>[] = [];
  const locations = new Map<string, number>();
  const closed = new Set(collapsed);
  const rowHeight = compact ? 32 : 44;
  const seen = new Map<string, number>();
  let heading: Extract<Positioned<T>, { kind: "group" }> | undefined;
  let height = 0;
  let panel: Positioned<T> | undefined;
  for (const row of entries) {
    const group = row.group;
    if (!group) heading = undefined;
    else if (!heading || heading.group.key !== group.key) {
      // The clock can move backwards. Keep distinct headers without reordering steps.
      const occurrence = seen.get(group.key) ?? 0;
      seen.set(group.key, occurrence + 1);
      const key = `group:${group.key}:${occurrence}`;
      heading = { kind: "group", group, first: row.key, key, top: height, height: 32, collapsed: closed.has(group.key) };
      locations.set(key, rows.length);
      rows.push(heading);
      height += heading.height;
    }
    if (heading?.collapsed) {
      locations.set(row.key, rows.length - 1);
      continue;
    }
    const item: Positioned<T> = { kind: "entry", key: row.key, top: height, height: rowHeight, row };
    if (row.key === expanded) {
      item.height += detailsHeight;
      panel = item;
    }
    locations.set(row.key, rows.length);
    rows.push(item);
    height += item.height;
  }
  return { rows, locations, height, panel, rowHeight, tip };
}

type Layout<T> = ReturnType<typeof operationLayout<T>>;

function firstAt(rows: Positioned<unknown>[], top: number) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].top + rows[mid].height <= top) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function operationAnchor(model: Layout<unknown>, top: number): OperationAnchor | null {
  const row = model.rows[firstAt(model.rows, top)];
  if (!row) return null;
  const anchor = { key: row.key, offset: top - row.top };
  return row.kind === "group" ? { ...anchor, fallback: row.first } : anchor;
}

export function anchorTop(model: Layout<unknown>, anchor: OperationAnchor | null) {
  if (!anchor) return 0;
  const index = model.locations.get(anchor.key) ?? (anchor.fallback ? model.locations.get(anchor.fallback) : undefined);
  if (index === undefined) return 0;
  const row = model.rows[index];
  const same = row.key === anchor.key || row.key === anchor.fallback;
  return row.top + (same ? Math.min(anchor.offset, row.height - 1) : 0);
}

/** Stay at the top for newly recorded steps. A filter revealing older rows above
 *  an open panel, on the other hand, should keep that panel in place. */
export function operationScrollTop(
  old: Layout<unknown> | undefined, layout: Layout<unknown>, top: number, height: number, anchor: OperationAnchor | null,
) {
  if (old && !top && layout.tip && layout.tip !== old.tip && layout.locations.has(layout.tip)) return 0;
  const panel = old?.panel;
  if (panel && panel.key === layout.panel?.key && panel.top < top + height && panel.top + panel.height > top)
    return layout.panel.top + Math.min(top - panel.top, layout.panel.height - 1);
  return anchorTop(layout, anchor);
}

/** Keep the single expanded panel mounted even while it is far outside the viewport. */
export function visibleOperations<T>({ rows, panel }: Layout<T>, top: number, height: number) {
  const start = Math.max(0, firstAt(rows, top) - 8);
  const end = firstAt(rows, top + height) + 9;
  const visible = rows.slice(start, end);
  if (panel && !visible.includes(panel)) {
    if (panel.top < top) visible.unshift(panel);
    else visible.push(panel);
  }
  return visible;
}

export type OperationColumn = {
  key: string;
  label: string;
  /** One column fills the available space. Lower priorities disappear first. */
  width?: number;
  priority?: number;
  resize?: (width: number) => void;
};

export function visibleColumns(columns: OperationColumn[], width: number) {
  const visible = new Set(columns);
  let required = 40 + columns.reduce((sum, column) => sum + (column.width ?? 184), 0);
  for (const column of [...columns].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))) {
    if (required <= width) break;
    if (!column.width) continue;
    required -= column.width;
    visible.delete(column);
  }
  return [...visible];
}
