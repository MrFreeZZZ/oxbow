import { consoleDays, consoleEntryKey as keyOf, exitOf, type ConsoleEntry, type ConsoleRan } from "./console.ts";
import type { PrefValue } from "./prefs.svelte";

export type Layout = PrefValue<"oxbow.console.layout">;
export type Shown = ConsoleEntry & { repo: string | null; log: string | null };

export function status(entry: ConsoleEntry) {
  if (entry.running) return "Running";
  if (entry.stopped) return "Stopped";
  if (!entry.failed) return "";
  const code = exitOf(entry);
  return code === null ? "Failed" : "Exit " + code;
}

export function commandStatus(command: ConsoleRan, heading: string, ownCount: number) {
  const state = command.running ? "Running" : command.stopped ? "Stopped" :
    command.code === null ? "Did not start" : command.code ? "Exit " + command.code : "";
  return !command.role && ownCount === 1 && state === heading ? "" : state;
}

export function selectAllEntries(entries: Shown[], current: Shown, inLog: boolean, ranges: Pick<Selection, "removeAllRanges"> | null) {
  ranges?.removeAllRanges();
  return new Set(inLog ? entries.map(keyOf) : [keyOf(current)]);
}

// A live snapshot can replace an operation's output without changing its key.
export function copyStillValid(original: Shown[], now: Shown[]) {
  return original.length === now.length && original.every((entry, i) => entry === now[i]);
}

export function markdown(text: string) {
  const ticks = text.match(/`+/g) ?? [];
  const length = ticks.reduce((n, run) => Math.max(n, run.length + 1), 3);
  const fence = "`".repeat(length);
  return fence + "text\n" + text.trimEnd() + "\n" + fence + "\n";
}

// One item per matching field, even when a line contains thousands of matches.
export type FieldMatch = { field: string; text: string; first: number; count: number };
export type Hit = FieldMatch & { occurrence: number };
export type Result = { key: string; first: number; count: number; fields: FieldMatch[] };

export function findPattern(text: string, matchCase: boolean) {
  return text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "gu" : "giu") : null;
}

export function findEntries(entries: Shown[], pattern: RegExp | null, nameOf: (path: string | null) => string) {
  const results = new Map<string, Result>();
  let count = 0;
  if (pattern) {
    const regex = new RegExp(pattern);
    for (const entry of entries) {
      const first = count;
      const fields: FieldMatch[] = [];
      function scan(field: string, text?: string) {
        if (!text) return;
        const start = count;
        while (regex.exec(text)) count++;
        if (count > start) fields.push({ field, text, first: start, count: count - start });
      }
      scan("title", entry.title);
      const heading = status(entry);
      scan("status", heading);
      scan("repo", nameOf(entry.repo));
      scan("note", entry.note);
      const ownCount = entry.commands.reduce((n, command) => n + (command.role ? 0 : 1), 0);
      entry.commands.forEach((command, i) => {
        scan("role" + i, command.role);
        scan("cmd" + i, command.display);
        scan("state" + i, commandStatus(command, heading, ownCount));
        command.output?.forEach((line, j) => scan(i + ":" + j, line.t));
      });
      if (first < count) {
        const key = keyOf(entry);
        results.set(key, { key, first, count: count - first, fields });
      }
    }
  }
  return { results, count };
}

export function hitAt(result: Result | undefined, at: number): Hit | undefined {
  const field = result?.fields.find((item) => item.first <= at && item.first + item.count > at);
  return field && { ...field, occurrence: at - field.first };
}

// Only retain offsets for the current long line. A new search releases the old pattern.
let line: { text: string; pattern: RegExp; offsets: number[] } | undefined;
export function matchOffsets(text: string, pattern: RegExp) {
  if (line?.pattern === pattern && line.text === text) return line.offsets;
  const offsets: number[] = [];
  for (const match of text.matchAll(new RegExp(pattern))) offsets.push(match.index, match.index + match[0].length);
  if (offsets.length > 128) line = { text, pattern, offsets };
  return offsets;
}

export type Highlight = { from: number; to: number; current: boolean };

// Count all occurrences, but only decorate a window around the current one.
export function highlights(result: Result | undefined, pattern: RegExp | null, at: number) {
  const marks = new Map<string, Highlight[]>();
  if (!result || !pattern) return marks;
  const start = Math.max(result.first, Math.min(at - 64, result.first + result.count - 128));
  const end = start + 128;
  for (const field of result.fields) {
    if (field.first >= end) break;
    if (field.first + field.count <= start) continue;
    const ranges: Highlight[] = [];
    const offsets = matchOffsets(field.text, pattern);
    for (let i = Math.max(start, field.first); i < Math.min(end, field.first + field.count); i++) {
      const index = 2 * (i - field.first);
      ranges.push({ from: offsets[index], to: offsets[index + 1], current: i === at });
    }
    marks.set(field.field, ranges);
  }
  return marks;
}

// A single occurrence may cross multiple interactive words in a command.
export function matchParts(text: string, marks: Highlight[], offset = 0) {
  const parts: { text: string; current?: boolean }[] = [];
  let from = 0;
  for (const mark of marks) {
    if (mark.to <= offset) continue;
    if (mark.from >= offset + text.length) break;
    const left = Math.max(0, mark.from - offset);
    if (from < left) parts.push({ text: text.slice(from, left) });
    from = Math.min(text.length, mark.to - offset);
    parts.push({ text: text.slice(left, from), current: mark.current });
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

export type LogRow = { top: number; height: number; key: string; dayIndex: number } & (
  | { kind: "day"; label: string; count: number }
  | { kind: "entry"; entry: Shown; group?: string; repeats: number }
);

export function rowEntry(row: Extract<LogRow, { kind: "entry" }>, collapsed: Map<string, string>, current?: Shown) {
  return current && collapsed.get(keyOf(current)) === row.key ? current : row.entry;
}

export function scrollAnchor(rows: LogRow[], top: number) {
  const row = rows.find(r => r.kind === "entry" && r.top + r.height > top + (rows[r.dayIndex]?.height ?? 0));
  return row && { key: row.key, offset: row.top - top };
}

export function anchoredTop(rows: LogRow[], anchor: { key: string; offset: number }) {
  const row = rows.find(r => r.key === anchor.key);
  return row && row.top - anchor.offset;
}

function repeats(a: Shown, b: Shown) {
  return a.kind !== "action" && a.kind === b.kind && a.log === b.log && a.title === b.title &&
    !a.failed && !b.failed && !a.stopped && !b.stopped && !a.running && !b.running &&
    a.commands.length === b.commands.length && a.commands.every((c, i) => c.display === b.commands[i].display);
}

// Only adjacent successful background work in the same journal can share a row.
// A search exposes matching entries, without changing the saved disclosures.
export function logRows(entries: Shown[], layout: Layout, compact: boolean, folded: Set<string>, expanded: Set<string>,
  matches: Map<string, Result>, searching: boolean) {
  const rows: LogRow[] = [];
  let top = 0;
  const collapsed = new Map<string, string>();
  const days = layout.days ? consoleDays(entries) : [{ day: "", entries }];
  for (const { day, entries: list } of days) {
    const dayIndex = day ? rows.length : -1;
    if (day) {
      const key = "day:" + new Date(list[0].time).setHours(0, 0, 0, 0);
      const height = compact ? 26 : 40;
      rows.push({ kind: "day", dayIndex, key, label: day, count: list.length, top, height });
      top += height;
      if (!searching && folded.has(key)) continue;
    }
    for (let i = 0; i < list.length;) {
      const start = i++;
      if (layout.repeated) {
        while (i < list.length && repeats(list[start], list[i])) i++;
      }
      const group = i - start > 1 ? keyOf(list[start]) : undefined;
      const matching = group && searching && list.slice(start, i).some(e => matches.has(keyOf(e)));
      const closed = group && !expanded.has(group) && !matching;
      if (closed) {
        const last = keyOf(list[i - 1]);
        for (let j = start; j < i - 1; j++) collapsed.set(keyOf(list[j]), last);
      }
      for (let j = closed ? i - 1 : start; j < i; j++) {
        const entry = list[j];
        const key = keyOf(entry);
        const height = (compact ? 29 : 56) + (matches.has(key) ? 21 : 0);
        rows.push({ kind: "entry", dayIndex, entry, key, top, height, group: matching ? undefined : group, repeats: !matching && (closed || j === start) ? i - start : 1 });
        top += height;
      }
    }
  }
  return { rows, height: top, collapsed };
}

export function visibleRows(rows: LogRow[], top: number, height: number) {
  const last = rows.at(-1);
  if (!last) return [];
  top = Math.max(0, Math.min(top, last.top + last.height - 1));
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].top + rows[mid].height <= top) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < rows.length && rows[end].top < top + height) end++;
  const start = Math.max(0, lo - 5);
  const visible = rows.slice(start, end + 5);
  const dayIndex = rows[lo]?.dayIndex;
  if (dayIndex >= 0) {
    const header = rows[dayIndex];
    const next = visible.find(item => item !== header && item.kind === "day" && item.top > top);
    const pinned = { ...header, top: Math.min(top, (next?.top ?? Infinity) - header.height) };
    if (dayIndex < start) visible.unshift(pinned);
    else visible[dayIndex - start] = pinned;
  }
  return visible;
}
