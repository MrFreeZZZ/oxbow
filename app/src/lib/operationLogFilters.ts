import { compileFileFilter, type FileFilterState } from "./fileFilter.ts";
import type { OpEntry, ReflogEntry } from "./types";

export type RecoveredFile = { id: string; size: number };
export type SizeBand = "all" | "small" | "medium" | "large";

export function filterRecoveredFiles(files: readonly RecoveredFile[], filter: FileFilterState, size: SizeBand): RecoveredFile[] {
  const match = compileFileFilter(filter);
  const mib = 1024 * 1024;
  return files.filter(file => {
    if (!match({ objectId: file.id })) return false;
    switch (size) {
      case "all": return true;
      case "small": return file.size < mib;
      case "medium": return file.size >= mib && file.size <= 8 * mib;
      case "large": return file.size > 8 * mib;
    }
  });
}

export function reflogKey(entry: Pick<ReflogEntry, "remote" | "source" | "selector" | "id" | "time">) {
  return JSON.stringify([entry.remote, entry.source, entry.selector, entry.id, entry.time]);
}

export const reflogSources: Record<string, string> = { head: "HEAD", local: "Local branches", remote: "Remote branches" };
export const reflogActions: Record<string, string> = {
  reset: "Reset", amend: "Amend", rebase: "Rebase", checkout: "Checkout", merge: "Merge", commit: "Commit",
  pull: "Pull", branch: "Branch", revert: "Revert", cherry: "Cherry-pick", forcePush: "Force Push", other: "Other",
};

export type StepFilters = {
  text: string;
  kind: string;
  branch: string;
  from?: number;
  until?: number;
  risky: boolean;
  failed: boolean;
};

export const datePresets = ["Any date", "Today", "Yesterday", "Last 7 days"] as const;
export type StepDate = typeof datePresets[number] | { first: string; last: string };

export function dateBounds(first: Date, last: Date) {
  return {
    from: new Date(first).setHours(0, 0, 0, 0) / 1000,
    until: new Date(last).setHours(24, 0, 0, 0) / 1000,
  };
}

export function stepDates(date: StepDate, today: Date) {
  const ago = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days);
  switch (date) {
    case "Any date": return {};
    case "Today": return dateBounds(today, today);
    case "Yesterday": return dateBounds(ago(1), ago(1));
    case "Last 7 days": return dateBounds(ago(6), today);
    default: {
      // Date inputs return YYYY-MM-DD. A date alone would be parsed at UTC midnight.
      const bounds = dateBounds(new Date(date.first + "T00:00"), new Date(date.last + "T00:00"));
      return bounds.from < bounds.until ? bounds : null;
    }
  }
}

export function stepBranches(entry: OpEntry) {
  const names: string[] = [];
  // HEAD already holds a short name (which can itself start with refs/heads/).
  for (const head of [entry.headBefore, entry.headAfter]) {
    if (head.branch) names.push(head.branch);
  }
  for (const ref of entry.refs) {
    if (ref.name.startsWith("refs/heads/")) names.push(ref.name.slice("refs/heads/".length));
  }
  return names;
}

export const riskyKinds = new Set(["reset", "discard", "drop"]);

export function filterSteps(all: readonly OpEntry[], query: StepFilters): OpEntry[] {
  const text = query.text.trim().toLowerCase();
  const match = (s: string | null) => s?.toLowerCase().includes(text);
  return all.filter(entry => {
    if (query.kind && query.kind !== entry.kind) return false;
    if (query.failed && !entry.failed || query.risky && !riskyKinds.has(entry.kind)) return false;
    if (query.from !== undefined && entry.time < query.from || query.until !== undefined && entry.time >= query.until) return false;
    if (query.branch && !stepBranches(entry).includes(query.branch)) return false;
    return !text || match(entry.title) || match(entry.detail)
      || [entry.headBefore, entry.headAfter].some(head => match(head.branch) || match(head.commit))
      || entry.refs.some(ref => match(ref.name) || match(ref.before) || match(ref.after));
  });
}
