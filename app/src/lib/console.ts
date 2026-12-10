// The Console's log as the core keeps it (oxbow_core::console), and what its window works out
// from it: which entries a filter shows, their days and times, how long each took.

export type ConsoleKind = "action" | "background" | "read";

/** A line a process printed; `e` when it went to standard error. */
export interface ConsoleLine {
  t: string;
  e?: boolean;
}

/** One process of an entry. */
export interface ConsoleRan {
  display: string;
  /** What Oxbow ran it for, e.g. "secrets check"; none for the action's own commands. */
  role?: string;
  time: number;
  millis: number;
  /** null when it was stopped or did not start. */
  code: number | null;
  stopped: boolean;
  output?: ConsoleLine[];
  running?: boolean;
}

export interface ConsoleEntry {
  id: number;
  /** Milliseconds since the epoch. */
  time: number;
  kind: ConsoleKind;
  title: string;
  millis: number;
  failed: boolean;
  stopped: boolean;
  /** Read with gitoxide inside Oxbow, without a git process. */
  gitoxide: boolean;
  note?: string;
  commands: ConsoleRan[];
  running?: boolean;
}

/** Captured output and context of one native command window. Revisions reject late reads. */
export interface CommandWindowState {
  revision: number;
  title: string;
  path: string;
  branch: string;
  commit: string;
  running: boolean;
  result: string;
  entry: ConsoleEntry | null;
}

export interface ConsoleRepo {
  name: string;
  /** null: what ran outside any repository. */
  path: string | null;
  /** Its log key: one for all worktrees of a repository. */
  log: string;
  count: number;
}

export interface ConsoleReference {
  log: string;
  id: number;
  time: number;
}

export interface ConsoleReveal {
  target: ConsoleReference;
  source: ConsoleRepo;
}

type EntryIdentity = Pick<ConsoleEntry, "id" | "time"> & { log?: string | null };

export const consoleEntryKey = ({ log, id, time }: EntryIdentity) => `${log ?? ""}:${id}:${time}`;

/** Resolve a reveal only to the same completed entry, even if a log or an ID was reused. */
export function consoleEntryFor<T extends ConsoleEntry & EntryIdentity>(entries: T[], target: ConsoleReference): T | undefined {
  const key = consoleEntryKey(target);
  return entries.find((entry) => !entry.running && consoleEntryKey(entry) === key);
}

export interface ConsoleRepos {
  /** The repository of the window used last. */
  current: string | null;
  repos: ConsoleRepo[];
}

/** A log key identifies the source even when the list is represented by another worktree. */
export function consoleRepoAt(sources: ConsoleRepos | null, path: string | null, log?: string): ConsoleRepo | undefined {
  return sources?.repos.find((repo) => log === undefined ? repo.path === path : repo.log === log);
}

/** Keep the exact choice and journal keys the sheet presented, even when focus moves later. */
export function consoleClearPlan(sources: ConsoleRepos | null, path: string | null | undefined, log?: string) {
  return {
    all: path === undefined,
    only: consoleRepoAt(sources, path === undefined ? (sources?.current ?? null) : path, log),
    repos: sources?.repos ?? [],
  };
}

export function consoleClearTargets({ all, only, repos }: ReturnType<typeof consoleClearPlan>): ConsoleRepo[] {
  return all ? repos : only ? [only] : [];
}

/** All, My Actions, Background (the timer's fetches and the reads). */
export type ConsoleFilter = "all" | "mine" | "background";

/** How many entries a repository's log keeps, as oxbow_core::console::KEEP. */
export const CONSOLE_KEEP = 1000;
/** Of those, how many reads at most, as oxbow_core::console::KEEP_READS. */
export const CONSOLE_KEEP_READS = 300;

/** Whether `entry` is shown under `filter` with the search `needle`. */
export function shows(entry: ConsoleEntry, filter: ConsoleFilter, needle: string): boolean {
  if (filter === "mine" && entry.kind !== "action") return false;
  if (filter === "background" && entry.kind === "action") return false;
  const n = needle.trim().toLowerCase();
  if (!n) return true;
  if (entry.title.toLowerCase().includes(n) || entry.note?.toLowerCase().includes(n)) return true;
  return entry.commands.some((c) => c.display.toLowerCase().includes(n) || c.role?.toLowerCase().includes(n) || c.output?.some((l) => l.t.toLowerCase().includes(n)));
}

/** The commands the action's sheet showed, which the Console shows in full. */
export const ownCommands = (entry: ConsoleEntry) => entry.commands.filter((c) => !c.role);
/** The commands Oxbow ran for the action: its checks, the secrets check, the snapshot for Undo. */
export const helperCommands = (entry: ConsoleEntry) => entry.commands.filter((c) => !!c.role);

/** A command that went wrong: exited with another code than 0. */
export const failed = (ran: ConsoleRan) => !ran.running && !ran.stopped && ran.code !== 0;

/** Unfold the failed commands of a reveal while keeping unrelated expansions. */
export function revealFolds(entry: ConsoleEntry & EntryIdentity, flipped: Set<string>): Set<string> {
  const key = consoleEntryKey(entry);
  const folds = new Set(flipped);
  const own = ownCommands(entry);
  own.forEach((ran, i) => {
    if (failed(ran)) folds.delete(`${key}:o${i}`);
  });
  if (!own.some(failed)) {
    helperCommands(entry).forEach((ran, i) => {
      if (failed(ran) && ran.output?.length) {
        folds.add(`${key}:h`);
        folds.add(`${key}:h${i}`);
      }
    });
  }
  return folds;
}

/** Drop expansions for entries that left the given logs. Other sources keep their expansions. */
export function retainedFolds(flipped: Set<string>, entries: EntryIdentity[], logs: (string | null)[], available?: (string | null)[]): Set<string> {
  if (!flipped.size) return flipped;
  const checked = new Set(logs.map((key) => key ?? ""));
  const known = available && new Set([...logs, ...available].map((key) => key ?? ""));
  const kept = new Set<string>();
  for (const entry of entries) {
    if (checked.has(entry.log ?? "")) kept.add(consoleEntryKey(entry));
  }
  const next = new Set([...flipped].filter((fold) => {
    const log = fold.slice(0, fold.indexOf(":"));
    return (!known || known.has(log)) && (!checked.has(log) || kept.has(fold.slice(0, fold.lastIndexOf(":"))));
  }));
  return next.size === flipped.size ? flipped : next;
}

/** The exit code to show on an entry that failed: of its first own command that did. */
export function exitOf(entry: ConsoleEntry): number | null {
  const own = entry.kind === "read" ? entry.commands : ownCommands(entry);
  return (own.find(failed) ?? entry.commands.find(failed))?.code ?? null;
}

/** "38 ms", "2.1 s", "1 min 4 s". */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const min = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${min} min ${s} s` : `${min} min`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "16:30:02", in the computer's time zone. */
export function clock(time: number): string {
  const d = new Date(time);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** The day header of `time`: "Today", "Yesterday", "Monday, 13 October", with the year when not this one's. */
export function dayOf(time: number, now: number = Date.now()): string {
  return dayLabel(now)(time);
}

function dayLabel(now: number): (time: number) => string {
  const today = new Date(now);
  const year = today.getFullYear();
  const month = today.getMonth();
  const date = today.getDate();
  const start = today.setHours(0, 0, 0, 0);
  const end = new Date(year, month, date + 1).getTime();
  const yesterday = new Date(year, month, date - 1).getTime();
  let older: { start: number; end: number; text: string } | undefined;
  return (time) => {
    if (time >= start && time < end) return "Today";
    if (time >= yesterday && time < start) return "Yesterday";
    if (older && time >= older.start && time < older.end) return older.text;
    const d = new Date(time);
    const day = `${WEEKDAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]}`;
    const text = d.getFullYear() === year ? day : `${day} ${d.getFullYear()}`;
    const olderStart = d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 1);
    older = { start: olderStart, end: d.setHours(0, 0, 0, 0), text };
    return text;
  };
}

/** Group an already sorted Console history into day headings. */
export function consoleDays<T extends Pick<ConsoleEntry, "time">>(entries: T[], now = Date.now()): { day: string; entries: T[] }[] {
  const label = dayLabel(now);
  const days: { day: string; entries: T[] }[] = [];
  for (const entry of entries) {
    const day = label(entry.time);
    if (days[days.length - 1]?.day !== day) days.push({ day, entries: [] });
    days[days.length - 1].entries.push(entry);
  }
  return days;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** `list` with `entry` in it: in place of the matching entry, or added in time order. A running
 *  one never takes the place of the same entry done: an update can come after the log has it. */
export function upsert<T extends ConsoleEntry & EntryIdentity>(list: T[], entry: T): T[] {
  const at = list.findIndex((e) => e.id === entry.id && e.time === entry.time && e.log === entry.log);
  if (at >= 0 && entry.running && !list[at].running) return list;
  if (at >= 0) return [...list.slice(0, at), entry, ...list.slice(at + 1)];
  let i = list.length;
  while (i > 0 && list[i - 1].time > entry.time) i--;
  return [...list.slice(0, i), entry, ...list.slice(i)];
}

/** `list` kept as each log keeps it: the newest {@link CONSOLE_KEEP} entries of each log `logOf`
 *  tells apart, of them at most {@link CONSOLE_KEEP_READS} reads. What still runs always stays. */
export function trimmed<T extends ConsoleEntry>(list: T[], logOf: (entry: T) => string | null): T[] {
  const entries = new Map<string | null, number>();
  const reads = new Map<string | null, number>();
  const drop = new Set<T>();
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry.running) continue;
    const log = logOf(entry);
    if (entry.kind === "read") {
      const n = (reads.get(log) ?? 0) + 1;
      reads.set(log, n);
      if (n > CONSOLE_KEEP_READS) {
        drop.add(entry);
        continue;
      }
    }
    const n = (entries.get(log) ?? 0) + 1;
    entries.set(log, n);
    if (n > CONSOLE_KEEP) drop.add(entry);
  }
  return drop.size ? list.filter((e) => !drop.has(e)) : list;
}

/** Of entries that came for logs while a load was on its way, the ones still to show once
 *  `cleared` were cleared: what still runs. A done one was in the log, and is gone with it,
 *  its earlier running updates too. */
export function afterClear<T extends { log: string | null; entry: ConsoleEntry }>(pending: T[], cleared: (string | null)[]): T[] {
  const logs = new Set(cleared);
  const key = (p: T) => consoleEntryKey({ ...p.entry, log: p.log });
  const done = new Set(pending.filter((p) => logs.has(p.log) && !p.entry.running).map(key));
  return pending.filter((p) => !logs.has(p.log) || (p.entry.running && !done.has(key(p))));
}

/** Lines of output shown at once under an action's own command; more fold under "N lines of output". */
export const OPEN_LINES = 8;

/** Whether an own command's output shows at once: it went wrong, or it is short and of an action. */
export function outputOpen(entry: ConsoleEntry, ran: ConsoleRan): boolean {
  const lines = ran.output?.length ?? 0;
  if (!lines) return false;
  if (failed(ran) || ran.running) return true;
  return entry.kind === "action" && lines <= OPEN_LINES;
}

/** The keys picked after a click on `key` in `order`: Shift picks the run from `anchor` to it,
 *  ⌘ (Ctrl elsewhere) adds or takes away that one, a plain click picks it alone. */
export function picked(order: string[], current: Set<string>, anchor: string | null, key: string, how: { range: boolean; toggle: boolean }): Set<string> {
  if (how.range && anchor !== null) {
    const from = order.indexOf(anchor);
    const to = order.indexOf(key);
    if (from >= 0 && to >= 0) {
      const run = order.slice(Math.min(from, to), Math.max(from, to) + 1);
      return new Set(how.toggle ? [...current, ...run] : run);
    }
  }
  if (how.toggle) {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  }
  return new Set([key]);
}

/** "2026-10-20 07:12:03", in the computer's time zone. */
export function stamp(time: number): string {
  const d = new Date(time);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(time)}`;
}

function ranState(ran: ConsoleRan): string {
  if (ran.running) return " · running…";
  if (ran.stopped) return " · stopped";
  if (failed(ran)) return ran.code === null ? " · did not start" : ` · exit ${ran.code}`;
  return "";
}

/** An entry as text for the clipboard: its time, title and how it ended, then every command it
 *  ran with what it printed, the ones Oxbow ran for it marked with what for. */
export function entryText(entry: ConsoleEntry, repo?: string): string {
  const exit = exitOf(entry);
  const end = entry.running ? "running…" : entry.stopped ? "stopped" : entry.failed ? (exit === null ? "failed" : `exit ${exit}`) : duration(entry.millis);
  const head = [stamp(entry.time), entry.title, repo, entry.gitoxide ? (entry.commands.length ? "gitoxide" : "gitoxide · no git process") : undefined, end];
  const lines = [head.filter(Boolean).join("  ·  ")];
  if (entry.note) lines.push(entry.note);
  for (const ran of entry.commands) {
    lines.push(`${ran.role ? `[${ran.role}] ` : ""}% ${ran.display}${ranState(ran)}`);
    for (const line of ran.output ?? []) lines.push(`  ${line.t}`);
  }
  return lines.join("\n");
}
