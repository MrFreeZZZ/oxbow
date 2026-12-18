import type { HistoryRow } from "./types";

// Formatting helpers and the branch palette.

/** Gray of commits that belong to no branch (made on a detached HEAD), as in oxbow-core. */
export const NO_BRANCH_COLOR = 11;

/** CSS variable for a lane color: 0 is the trunk (Steel), 1..8 the branch palette. */
export const lane = (color: number) => `var(--lane-${color})`;
/** Darker (light theme) or brighter (dark theme) text color for labels on a lane tint. */
export const plate = (color: number) => `var(--plate-${color})`;
/** A soft tint of a lane color, for selection and label fills. */
export const tint = (color: number, strength: "soft" | "label" | "bar" | "head" = "soft") =>
  `color-mix(in srgb, var(--lane-${color}) var(--tint-${strength}), transparent)`;

export const shortId = (id: string) => id.slice(0, 7);

const minute = 60;
const hour = 60 * minute;
const day = 24 * hour;

const timeOfDay = (date: Date) =>
  date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** "2 min ago", "3 hr ago", "Yesterday 17:05", "Mon 09:12", "12 Mar", "12 Mar 2023". */
export function relativeTime(seconds: number, now = Date.now() / 1000): string {
  const diff = Math.max(0, now - seconds);
  if (diff < minute) return "Just now";
  if (diff < hour) return `${Math.floor(diff / minute)} min ago`;
  const date = new Date(seconds * 1000);
  const today = new Date(now * 1000);
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (sameDay(date, today)) return `${Math.floor(diff / hour)} hr ago`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (sameDay(date, yesterday)) return `Yesterday ${timeOfDay(date)}`;
  if (diff < 6 * day) return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${timeOfDay(date)}`;
  const sameYear = date.getFullYear() === today.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

/** "5m", "3h", "4d", "12 Mar": for tight spots like the sidebar. */
export function shortTime(seconds: number, now = Date.now() / 1000): string {
  const diff = Math.max(0, now - seconds);
  if (diff < hour) return `${Math.max(1, Math.floor(diff / minute))}m`;
  if (diff < day) return `${Math.floor(diff / hour)}h`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d`;
  const date = new Date(seconds * 1000);
  const sameYear = date.getFullYear() === new Date(now * 1000).getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { month: "short", year: "numeric" });
}

/** Calendar day bucket and header label for History day dividers. */
export function historyDayGroup(seconds: number, now = Date.now() / 1000): { key: string; label: string } {
  const date = new Date(seconds * 1000);
  const today = new Date(now * 1000);
  const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  if (date.toDateString() === today.toDateString()) return { key, label: "Today" };
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return { key, label: "Yesterday" };
  const sameYear = date.getFullYear() === today.getFullYear();
  return {
    key,
    label: date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" }),
  };
}

export function historyDayLayout(
  rows: readonly Pick<HistoryRow, "id" | "time" | "authorName" | "worktree">[],
  hasOutsideMatch: boolean,
  authorSearch: boolean,
) {
  const headers: { index: number; height: number; label: string; key: string }[] = [];
  const sameAuthorAsPrev: boolean[] = [];
  let lastDayKey: string | null = null;
  let lastAuthor: string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.worktree || (i === 0 && hasOutsideMatch)) {
      sameAuthorAsPrev.push(false);
      continue;
    }
    const { key, label } = historyDayGroup(row.time);
    const newDay = key !== lastDayKey;
    // Author dates can recur in graph order. The first commit identifies each run.
    if (newDay) headers.push({ index: i, height: 26, label, key: row.id });
    sameAuthorAsPrev.push(!newDay && lastAuthor === row.authorName && !authorSearch);
    lastDayKey = key;
    lastAuthor = row.authorName;
  }
  return { headers, sameAuthorAsPrev };
}

/** Compact History timestamp: relative age on Today, local HH:MM under older day dividers. */
export function historyRowTime(seconds: number, now = Date.now() / 1000): string {
  const date = new Date(seconds * 1000);
  const today = new Date(now * 1000);
  if (date.toDateString() === today.toDateString()) return shortTime(seconds, now);
  return timeOfDay(date);
}

/** Long or hash-suffixed preview/nightly tags use a quieter tag treatment than release tags. */
export function isAutoTag(name: string): boolean {
  return /-[0-9a-f]{7,}$|^preview-|^nightly-/.test(name) || name.length > 16;
}

/** Full date for the commit panel, in the commit's own time zone offset. */
export function fullDate(seconds: number, offset: number): string {
  const local = new Date((seconds + offset) * 1000);
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  const zone = `${sign}${String(Math.floor(abs / 3600)).padStart(2, "0")}${String(Math.floor((abs % 3600) / 60)).padStart(2, "0")}`;
  const date = local.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const time = local.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${date} at ${time} (${zone})`;
}

/** Stable color for a person, from their email: an avatar fill of its own palette, so the branch
 *  palette in Settings never recolors people. */
export const person = (email: string) => `var(--person-${personColor(email)})`;

function personColor(email: string): number {
  let hash = 0x811c9dc5;
  for (const ch of email.toLowerCase()) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 1 + (hash % 9);
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

/** Split a path into its folder (with trailing slash) and file name. */
export function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

/** File tabs drawn at most: thousands of files draw the ones around the open tab. */
export const TAB_WINDOW = 100;

/** Which of `count` file tabs to draw, around the open one at `at` (-1 when none is). */
export function tabWindow(count: number, at: number): { start: number; end: number } {
  if (count <= TAB_WINDOW) return { start: 0, end: count };
  const start = Math.max(0, Math.min(Math.max(at, 0) - TAB_WINDOW / 2, count - TAB_WINDOW));
  return { start, end: start + TAB_WINDOW };
}

/**
 * Short labels for file tabs: the file name, and for files that share a name, as many parent
 * folders as it takes to tell them apart, like PyCharm: "email/README.md", "resetpwd/README.md".
 */
export function tabLabels(paths: string[]): Map<string, string> {
  const parts = new Map(paths.map((p) => [p, p.split("/")]));
  const label = (p: string, depth: number) => parts.get(p)!.slice(-depth).join("/");
  const depth = new Map(paths.map((p) => [p, 1]));
  // Deepen every label that still collides until all are unique or show the whole path.
  for (;;) {
    const seen = new Map<string, string[]>();
    for (const p of paths) {
      const l = label(p, depth.get(p)!);
      // Grow the group in place: copying it on every add costs N² for thousands of index.ts.
      const group = seen.get(l);
      if (group) group.push(p);
      else seen.set(l, [p]);
    }
    let grew = false;
    for (const group of seen.values()) {
      if (group.length < 2) continue;
      for (const p of group) {
        if (depth.get(p)! < parts.get(p)!.length) {
          depth.set(p, depth.get(p)! + 1);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return new Map(paths.map((p) => [p, label(p, depth.get(p)!)]));
}

export function fileDeletionWidth(files: readonly ({ deletions: number } | null)[], total = 0): string {
  const max = files.reduce((max, file) => Math.max(max, file?.deletions ?? 0), total);
  return `${String(max).length + 1}ch`;
}
