import type { CiJob, CiTarget, JobKey, RunKey, RunSummary } from "./types.ts";

export function sameTarget(a: CiTarget | null, b: CiTarget): boolean {
  return !!a && a.provider === b.provider && a.host === b.host && a.projectId === b.projectId &&
    a.path === b.path && a.account === b.account && a.session === b.session;
}

export function sameRun(a: RunKey | null, b: RunKey): boolean {
  return !!a && a.id === b.id && sameTarget(a.target, b.target);
}

export function chooseJob(jobs: CiJob[], key: JobKey | null): CiJob | null {
  return (key && jobs.find(job => sameRun(key.run, job.key.run) && key.id === job.key.id && key.attempt === job.key.attempt))
    ?? jobs.find(job => !job.retried && job.status === "failed")
    ?? jobs.find(job => job.status === "running")
    ?? jobs.find(job => !job.retried) ?? jobs[0] ?? null;
}

export function revealStage(collapsed: string[], job: CiJob | null) {
  return job?.stage ? collapsed.filter(stage => stage !== job.stage) : collapsed;
}

// A direct link or a running-only page can arrive before intervening history pages.
// The provider's decimal IDs break same-second ties without losing precision.
function newestFirst(a: RunSummary, b: RunSummary) {
  if (a.createdAt !== null && b.createdAt !== null && a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  const left = a.key.id, right = b.key.id;
  if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) return 0;
  return right.length - left.length || right.localeCompare(left);
}

// An active snapshot updates existing IDs while retaining the rest of the history.
export function mergePage(rows: RunSummary[], page: RunSummary[], mode: boolean | "active"): RunSummary[] {
  const prior = new Map(rows.map(row => [row.key.id, row]));
  const next = new Map(mode === false ? [] : prior);
  for (const row of page) {
    const old = prior.get(row.key.id);
    if (mode === true && old) continue;
    // GitLab omits review links, actor and warning details in its list response.
    const value = old && row.key.target.provider === "gitlab" && old.sha === row.sha && old.rawStatus === row.rawStatus
      ? { ...row, reviews: old.reviews, actor: row.actor ?? old.actor,
        title: row.title === `Pipeline #${row.number}` ? old.title : row.title,
        status: old.status === "warning" ? old.status : row.status,
        refType: row.refType === "unknown" ? old.refType : row.refType }
      : row;
    next.set(row.key.id, old && JSON.stringify(old) === JSON.stringify(value) ? old : value);
  }
  const result = [...next.values()].sort(newestFirst);
  return rows.length === result.length && result.every((row, i) => row === rows[i]) ? rows : result;
}
