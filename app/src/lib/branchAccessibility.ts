import type { History, RefInfo } from "./types";

const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;

/** Counts and wording shared by both local branch lists. Only HEAD has rewrite detection. */
export function branchTracking(
  history: Pick<History, "head" | "tracking" | "problems" | "fetched">,
  ref: Pick<RefInfo, "name" | "tracking">,
) {
  const t = ref.name === history.head.branch ? history.tracking ?? ref.tracking : ref.tracking;
  const gone = t?.gone ?? false;
  const ahead = t && !gone ? t.ahead : 0;
  const behind = t && !gone && !t.rewritten ? t.behind : 0;
  const local = t?.remote === ".";
  const upstream = t ? (local ? t.branch : `${t.remote}/${t.branch}`) : "";
  const push = t?.rewritten ? "to force push" : "to push";
  const aheadLabel = ahead ? `${commits(ahead)} ${local ? `ahead of local upstream ${upstream}` : push}` : "";
  const behindLabel = behind ? `${commits(behind)} ${local ? `behind local upstream ${upstream}` : "to pull"}` : "";
  const label = [gone ? `upstream ${upstream} deleted` : "", aheadLabel, behindLabel].filter(Boolean);
  const detail: string[] = [];
  if (t) {
    if (!gone) {
      detail.push(local ? `Compared with local upstream ${upstream}.` : `Compared with the local copy of ${upstream}. Fetch updates that copy.`);
      if (t.rewritten) detail.push("The upstream still has old versions of rewritten commits.");
    }
    if (!local) {
      const time = history.fetched.find((f) => f.remote === t.remote)?.time;
      detail.push(`Last fetch from ${t.remote}: ${time == null ? "unknown" : new Date(time * 1000).toLocaleString()}`);
    }
  }
  if (history.problems.some((p) => p.part === "tracking"))
    label.push(t ? "upstream status may be out of date" : "upstream status unknown");
  return { ahead, behind, aheadLabel, behindLabel, gone, label, title: [ref.name, ...label, ...detail].join("\n") };
}

interface BranchStatus {
  name: string;
  current: boolean;
  tracking: ReturnType<typeof branchTracking>;
  worktree?: { name: string; missing: boolean } | null;
  pullNumber?: number | null;
  mergeNumber?: number | null;
  operation?: string | null;
}

/** The visible badges need words when the row has an explicit accessible name. */
export function branchAccessibleName(status: BranchStatus): string {
  const parts = [status.name];
  if (status.current) parts.push("current branch");
  parts.push(...status.tracking.label);
  if (status.worktree) parts.push(`checked out in ${status.worktree.name}${status.worktree.missing ? ", folder missing" : ""}`);
  if (status.pullNumber) parts.push(`pull request #${status.pullNumber}`);
  if (status.mergeNumber) parts.push(`merge request !${status.mergeNumber}`);
  if (status.operation) parts.push(`${status.operation.toLowerCase()} in progress`);
  return parts.join(", ");
}
