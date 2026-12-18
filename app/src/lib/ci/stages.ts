import type { CiJob, CiStatus } from "./types.ts";

const priority: CiStatus[] = ["failed", "running", "waiting", "queued", "manual", "warning", "canceled", "unknown", "passed", "skipped"];

export function stages(jobs: CiJob[], order: string[] | null = null) {
  const groups = new Map<string, CiJob[]>();
  for (const stage of order ?? []) groups.set(stage, []);
  for (const job of jobs) {
    if (job.retried) continue;
    const stage = job.stage || "Jobs";
    if (!groups.has(stage)) groups.set(stage, []);
    groups.get(stage)!.push(job);
  }
  return [...groups].filter(([, group]) => group.length).map(([name, group]) => ({
    name, jobs: group, passed: group.filter(job => job.status === "passed").length,
    status: priority.find(s => group.some(job => job.status === s)) ?? "unknown" as CiStatus,
  }));
}
export type Stage = ReturnType<typeof stages>[number];
