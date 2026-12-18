import { resultFilters, type Plan } from "./actions.ts";
import type { CiState, CiPosition } from "./state.svelte";
import type { CiOutcome, RunDetail } from "./types.ts";

function changed(plan: Plan, result: CiOutcome, detail: RunDetail) {
  if (result.stopped || result.approvedOnly || result.uncertain) return true;
  if (plan.op === "new" || plan.op === "runAgain") return true;
  if (plan.op === "cancelRun") return detail.summary.status !== plan.run?.status;
  if (plan.target.provider === "github") return detail.summary.attempt !== plan.run?.attempt;
  if (plan.op === "rerunFailed") return detail.summary.status !== plan.run?.status;
  if (result.job && result.job !== plan.jobs[0]?.key.id) return detail.jobs.some(j=>j.key.id===result.job);
  return plan.jobs.some(before=>{
    const current = detail.jobs.find(j=>j.key.id===before.key.id);
    return current && (current.status !== before.status || current.deployment?.pending !== before.deployment?.pending ||
      current.deployment?.rejected !== before.deployment?.rejected);
  });
}

export function hasNavigated(before: CiPosition, after: CiPosition) {
  return before.run!==after.run || before.job!==after.job || before.pinned!==after.pinned ||
    before.filters!==after.filters || before.compactDetail!==after.compactDetail;
}

// Read only. An accepted mutation can take a few seconds to appear in the provider's listing.
export async function revealResult(ci: CiState, plan: Plan, result: CiOutcome, current: () => boolean) {
  let cleared = false;
  const id = result.run;
  for (let step=0; step<4 && current(); step++) {
    if (step) {
      // A person who navigated away during the wait keeps their new selection.
      const before = ci.position();
      await new Promise(resolve=>setTimeout(resolve,2000*step));
      if (hasNavigated(before,ci.position())) break;
    }
    if (!current()) break;
    const before = ci.position();
    const revision = ci.navigation;
    if (ci.loading) await ci.refresh();
    if (!current()) break;
    await ci.refresh();
    if (!current() || revision !== ci.navigation || !id || ci.error) break;
    const after = ci.position();
    // Refresh can remove the former row from a status filter or replace a retried job.
    // Preserve an explicit navigation whenever its original target is still present.
    if (before.filters!==after.filters || before.compactDetail!==after.compactDetail || before.pinned!==after.pinned ||
        (before.run!==after.run && ci.visible.some(row=>row.key.id===before.run)) ||
        (before.run===after.run && before.job!==after.job && ci.detail?.jobs.some(job=>job.key.id===before.job))) break;
    await ci.selectRun({id,target:plan.target});
    if (!current() || ci.position().run!==id || ci.filters!==after.filters || ci.pinned!==null) break;
    const detail = ci.detail;
    if (detail?.summary.key.id!==id || ci.detailError) continue;
    const next = resultFilters(ci.runs,detail.summary,ci.filters);
    if (JSON.stringify(next)!==JSON.stringify(ci.filters)) {
      ci.setFilters(next);
      ci.compactDetail = true;
      cleared = true;
    }
    if (result.job && plan.target.provider==="gitlab") {
      const job = detail.jobs.find(j=>j.key.id===result.job);
      if (job) ci.selectJob(job.key);
    }
    if (changed(plan,result,detail)) return cleared ? " Cleared conflicting filters." : "";
  }
  return id ? " Refresh to check the latest status." : "";
}
