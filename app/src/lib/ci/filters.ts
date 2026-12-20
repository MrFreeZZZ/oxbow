import type { CiStatus, RunSummary } from "./types.ts";
import { latestFailures } from "./summary.ts";

export interface CiFilters {
  workflowId: string;
  branch: string;
  status: CiStatus | "latest" | "";
  query: string;
}

export const emptyFilters = (): CiFilters => ({ workflowId: "", branch: "", status: "", query: "" });

export function filterRuns(rows: RunSummary[], filters: CiFilters): RunSummary[] {
  const { status, branch, workflowId } = filters;
  const query = filters.query.trim().toLowerCase();
  const candidates = status === "latest" ? latestFailures(rows) : rows;
  return candidates.filter(row =>
    (!status || status === "latest" || row.status === status) &&
    (!branch || row.refName === branch) &&
    (!workflowId || row.workflow?.id === workflowId) &&
    (!query || [row.title, row.refName, row.sha, row.actor, "#" + row.number, row.workflow?.name,
      row.status, row.rawStatus, row.status === "waiting" ? "approval" : ""].join(" ").toLowerCase().includes(query)));
}
