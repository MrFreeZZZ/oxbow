import type { CiSummary, RunSummary } from "./types.ts";

// Pages arrive newest first. Even a hidden success supersedes the older failure.
export function latestFailures(rows: RunSummary[]): RunSummary[] {
  const seen = new Map<string, Set<RunSummary["refType"]>>();
  return rows.filter(row => {
    // GitLab's list can omit the tag flag. Only split refs known to be distinct.
    const key = JSON.stringify([row.refName, row.workflow?.id]);
    const types = seen.get(key) ?? new Set<RunSummary["refType"]>();
    const superseded = types.has(row.refType) || types.has("unknown") || (row.refType === "unknown" && types.size > 0);
    types.add(row.refType);
    seen.set(key, types);
    if (superseded) return false;
    return row.status === "failed";
  });
}

export function badge(summary: CiSummary | null, failures: number) {
  return { running: summary?.complete ? summary.running : null, failures };
}

export function runListHint(rows: RunSummary[]): string {
  return rows.map(row => [row.workflow?.name, `#${row.number}`, row.refName].filter(Boolean).join(" · ")).join("\n");
}
