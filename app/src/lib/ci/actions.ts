import { sameRun, sameTarget } from "./selection.ts";
import { filterRuns, type CiFilters } from "./filters.ts";
import type { CiAction, CiIntent, CiJob, CiOutcome, CiRef, CiTarget, RunDetail, RunSummary } from "./types.ts";
import type { RunOperation } from "./view.ts";

type Access = { selected?: RunSummary | null; target: CiTarget | null; pinned: number | null; error: string; detailError: string };
export type Plan = { op: RunOperation; target: CiTarget; run?: RunSummary; jobs: CiJob[] };
export type Decision = "reject" | "approve" | "approveRun";
export const stale = "The run has changed. Check the current job status.";

export function projectBlock(ci: Access, busy: boolean) {
  if (!ci.target?.account) return "Sign in to manage this project.";
  if (ci.target.projectId === ci.target.path) return "Checking project identity…";
  if (busy) return "Another request is in progress.";
  return ci.error;
}

export function availableActions(ci: Access, busy: boolean, detail: RunDetail, job?: CiJob) {
  const run = detail.summary;
  if (ci.pinned != null || job?.retried || !sameTarget(ci.target,run.key.target)) return [];
  const newer = ci.selected && sameRun(ci.selected.key,run.key) && (ci.selected.attempt ?? 0) > (run.attempt ?? 0);
  const common = projectBlock(ci,busy) || ci.detailError || (newer ? stale : "") ||
    (!detail.jobsComplete || !run.sha || run.status === "unknown" || job?.status === "unknown" ? "Refresh to check the current status." : "");
  const actions = job ? job.actions : detail.actions;
  const protectedRun = !job && detail.jobs.some(j => !j.retried && (j.deployment?.rejected || j.deployment?.pending));
  const result: {action: CiAction; reason: string}[] = [];
  for (const action of actions) {
    if (protectedRun && action !== "cancelRun") continue;
    if (job?.deployment?.rejected) continue;
    if (action === "approve" || action === "reject") {
      if (!job?.deployment?.pending) continue;
    } else if (job?.deployment?.pending || job?.status === "waiting") continue;
    if (job && !job.stage && ["playJob","approve","reject"].includes(action)) continue;
    let reason = common;
    if (job && ["playJob","approve","reject"].includes(action) && job.gate !== "ready") {
      reason ||= typeof job.gate === "object" ? "Waiting for " + job.gate.waiting + "." :
        "Couldn’t verify dependencies. Open the pipeline in GitLab.";
    }
    result.push({action, reason});
  }
  return result;
}

export function stageActions(ci: Access, busy: boolean, detail: RunDetail, jobs: CiJob[]) {
  const manual: CiJob[] = [], approvals: {job: CiJob; reason: string}[] = [];
  let reason = "";
  for (const job of jobs) {
    for (const item of availableActions(ci,busy,detail,job)) {
      if (item.action === "playJob" && job.stage) {
        manual.push(job);
        reason ||= item.reason;
      }
      if (item.action === "approve") approvals.push({job,reason:item.reason});
    }
  }
  return {manual,reason,approvals};
}

export function checkPlan(ci: Access & {detail: RunDetail | null}, plan: Plan, decision?: Decision) {
  const {op,run,jobs,target} = plan;
  if (target !== ci.target) return stale;
  if (op === "new") return projectBlock(ci,false);
  const detail = ci.detail;
  if (!detail || !run || !sameRun(detail.summary.key,run.key) || detail.summary.attempt !== run.attempt ||
      detail.summary.sha !== run.sha || detail.summary.refName !== run.refName) return stale;
  const lookup = (action: CiAction, job?: CiJob) =>
    availableActions(ci,false,detail,job).find(item => item.action === action)?.reason ?? stale;
  if (op === "playStage") {
    const group = detail.jobs.filter(j => j.stage === jobs[0]?.stage);
    const {manual,reason} = stageActions(ci,false,detail,group);
    const ids = new Set(jobs.map(j=>j.key.id));
    if (!jobs.length || ids.size !== jobs.length || ids.size !== manual.length || manual.some(j=>!ids.has(j.key.id))) return stale;
    if (jobs.some(job=>!sameRun(job.key.run,run.key) || job.key.attempt!==run.attempt)) return stale;
    return reason;
  }
  if (op === "cancelRun" || op === "rerunAll" || op === "rerunFailed" || op === "runAgain") return lookup(op);
  const before = jobs[0];
  const job = detail.jobs.find(j => j.key.id === before?.key.id);
  if (!job || !sameRun(before.key.run,run.key) || job.key.attempt !== before.key.attempt ||
      job.status !== before.status || job.deployment?.id !== before.deployment?.id ||
      job.deployment?.environment !== before.deployment?.environment) return stale;
  return lookup(op === "variables" ? "playJob" : decision === "reject" ? "reject" : op,job);
}

export function intentFor({op,run,jobs}: Plan, fields: Record<string,string> = {}, reference: CiRef | null = null,
    workflow: string | null = null, decision: Decision = "approve", comment = ""): CiIntent {
  if (op === "new" && reference) return {kind:"start",reference,workflow,fields};
  if (!run || op === "new") throw new Error(stale);
  const origin = {run:run.key.id,sha:run.sha};
  const job = jobs[0];
  if (op === "playStage") return {kind:"stage",...origin,stage:job.stage!,jobs:jobs.map(j=>j.key.id),fields};
  if (op === "approve") {
    if (!job.deployment) throw new Error(stale);
    return {kind:"deployment",...origin,job:job.key.id,deployment:job.deployment.id,
      environment:job.deployment.environment,approve:decision !== "reject",play:decision === "approveRun",comment};
  }
  const attempt = run.attempt;
  if (op === "cancelRun" || op === "rerunAll" || op === "rerunFailed" || op === "runAgain")
    return {kind:"run",...origin,attempt,action:op,reference};
  return {kind:"job",...origin,attempt,action:op === "variables" ? "playJob" : op,job:job.key.id,status:job.status,fields};
}

export function resultFilters(rows: RunSummary[], row: RunSummary, filters: CiFilters) {
  const next = {...filters};
  const candidates = rows.some(r=>r.key.id === row.key.id)
    ? rows.map(r=>r.key.id===row.key.id ? row : r) : [row,...rows];
  for (const key of Object.keys(filters) as (keyof CiFilters)[]) {
    if (filters[key] && !filterRuns(candidates,{workflowId:"",branch:"",status:"",query:"",[key]:filters[key]}).some(r=>r.key.id===row.key.id))
      next[key] = "";
  }
  return next;
}

export function outcomeMessage(plan: Plan, result: CiOutcome, decision?: Decision) {
  if (result.stopped) {
    const names = (ids: string[]) => ids.map(id=>plan.jobs.find(j=>j.key.id===id)?.name ?? id).join(", ");
    const rest = plan.jobs.map(j=>j.key.id).filter(id=>id!==result.stopped && !result.started.includes(id));
    return "Started " + names(result.started) + ". " + (result.uncertain ? "Unknown outcome for " : "Couldn’t start ") +
      names([result.stopped]) + "." + (rest.length ? " Not attempted: " + names(rest) + "." : "");
  }
  if (result.approvedOnly) return result.uncertain ? "Approved. The job’s start is unconfirmed." :
    "Approved. The job could not be started. Check the remaining approvals and job status.";
  if (result.uncertain) return actionError("unknownOutcome");
  if (plan.op === "approve") return decision === "reject" ? "Deployment rejected." :
    decision === "approveRun" ? "Approved and requested the job." : "Deployment approved. No job was started.";
  if (plan.op === "cancelRun" || plan.op === "cancelJob") return "Cancellation requested.";
  if (plan.op === "rerunJob") return "Requested a retry of " + plan.jobs[0].name +
    (plan.target.provider==="github" ? " and its dependent jobs." : ".");
  if (plan.op === "playJob" || plan.op === "variables") return "Requested a start for " + plan.jobs[0].name + ".";
  if (!result.run) return "Request accepted. GitHub returned no run ID. Check the run list.";
  return "Request accepted.";
}

export function actionError(reason: unknown) {
  switch (reason) {
    case "stale": return stale;
    case "forbidden": case "signedOut": return "You don’t have permission to perform this action.";
    case "offline": return "Offline. Check your connection.";
    case "unsupported": return "This action isn’t supported here. Check the provider’s requirements.";
    case "rateLimited": return "The provider’s request limit was reached.";
    case "unknownOutcome": return "The request may have succeeded. Refresh before trying again.";
    case "notFound": return "The requested resource is no longer available.";
    default: return "Couldn’t complete the request. Check the current status.";
  }
}

// One write per project across repository tabs. Never replay a failed request.
const pending = new Set<string>();
export async function executeOnce<T>(target: CiTarget, write: () => Promise<T>) {
  const key = JSON.stringify([target.provider,target.host,target.projectId]);
  if (pending.has(key)) return null;
  pending.add(key);
  try { return await write(); }
  finally { pending.delete(key); }
}
