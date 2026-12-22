<script lang="ts">
  import { availableActions, stageActions } from "./actions";
  import { tick } from "svelte";
  import type { CiState } from "./state.svelte";
  import type { CiJob, RunDetail } from "./types";
  import type { RequestAction } from "./view";
  import { ciDuration, statusPresentation } from "./status";
  import { stages } from "./stages";
  import Icon from "../LucideIcon.svelte";
  import Status from "./Status.svelte";

  let { busy, ci, now, detail, request }: { busy: boolean; ci: CiState; now: number; detail: RunDetail; request: RequestAction } = $props();
  const lab = $derived(detail.summary.key.target.provider === "gitlab");
  const groups = $derived(stages(detail.jobs,detail.stages));
  let rows: HTMLDivElement;
  function reveal() {
    const row = rows?.querySelector<HTMLElement>(".job.picked");
    if (!row) return;
    row.scrollIntoView({block:"nearest"});
    const next = row.closest(".jobGroup")?.nextElementSibling;
    if (next?.classList.contains("stage-head") && next.getBoundingClientRect().bottom - row.getBoundingClientRect().top < (rows.closest(".scroll")?.clientHeight ?? 0))
      next.scrollIntoView({block:"nearest"});
  }
  const selectedId = $derived(ci.job?.key.id);
  $effect(() => {
    const id = selectedId;
    void ci.collapsed;
    if (id) void tick().then(reveal);
  });
  $effect(() => {
    const parent = rows?.closest(".scroll");
    if (!parent) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(parent);
    return () => observer.disconnect();
  });
  function focusJob(e: KeyboardEvent, job: CiJob) {
    const buttons = Array.from(rows.querySelectorAll<HTMLButtonElement>(".job-main"));
    const index = buttons.indexOf(e.currentTarget as HTMLButtonElement);
    const next = ({ArrowDown:index+1,ArrowUp:index-1,Home:0,End:buttons.length-1} as Record<string,number>)[e.key];
    if (next == null) return;
    e.preventDefault();
    const button = buttons[Math.min(buttons.length - 1,Math.max(0,next))];
    if (button && job.key.id !== button.dataset.id) { button.focus(); button.click(); }
  }
</script>

{#snippet row(job: CiJob)}
  {const picked = $derived(ci.job?.key.id === job.key.id)}
  <div class={["job", { picked }]}>
    <button class="job-main" data-id={job.key.id} aria-current={picked?"true":"false"} onclick={()=>ci.selectJob(job.key)} onkeydown={e=>focusJob(e,job)}>
      <Status status={job.status} raw={job.rawStatus} size={14}/>
      <span class="grow truncate" data-tooltip={job.name}>{job.name}</span>
      {#if job.retried}<span class="muted">#{job.key.id}</span>{/if}
      {#if job.allowFailure && job.status==="warning"}<span class="allow-fail">allowed to fail</span>{/if}
      {#if job.deployment || job.status==="waiting"}
        <span class="approval-pill truncate" style:max-width="50%" data-tooltip={job.deployment?.environment}>
          {job.deployment?.rejected?"rejected":job.deployment?.pending ? "approval · "+job.deployment.pending : job.deployment?"approved":"approval"}
          {job.deployment?.environment ?? ""}
        </span>
      {/if}
      {#if !job.deployment || job.status!=="waiting"}
        <span class="time">{["manual","waiting","queued","skipped"].includes(job.status)?statusPresentation(job.status).label:ciDuration(job,now)}</span>
      {/if}
    </button>
    {#each availableActions(ci,busy,detail,job) as {action,reason}}
      {#if action==="playJob" || action==="cancelJob" || action==="rerunJob" || action==="approve"}
        {const label = $derived(action==="playJob"?"Run":action==="approve"?"Approve":action==="cancelJob"?"Cancel":lab?"Retry":"Re-run")}
        <button class={["button mini icon-only job-act", { always: action==="playJob" || action==="approve" }]}
          disabled={!!reason} data-tooltip={reason || (label+" job")} aria-label={label+" "+job.name} onclick={()=>request(action,detail.summary.key,[job])}>
          <Icon name={action==="playJob"?"square-play":action==="approve"?"lock-open":action==="cancelJob"?"circle-stop":"rotate-cw"} size={13}/>
        </button>
      {/if}
    {/each}
  </div>
{/snippet}

<div bind:this={rows}>
  <div class="caption">{lab?"Stages":"Jobs"} <span>{detail.jobs.filter(j=>!j.retried).length}</span></div>
  {#if !detail.jobs.length}
    <div class="muted">{detail.summary.status==="queued"?"Waiting for a runner…":"No jobs available."}</div>
  {:else if lab}
    {#each groups as group (group.name)}
      {const closed = $derived(ci.collapsed.includes(group.name))}
      {const {manual,reason,approvals} = $derived(stageActions(ci,busy,detail,group.jobs))}
      <div class="stage-head">
        <button class="groupTitle flex" aria-expanded={!closed} onclick={()=>ci.toggleStage(group.name)}>
          <Icon name={closed?"chevron-right":"chevron-down"} size={13}/>
          <Status status={group.status} size={13}/>
          <strong class="truncate">{group.name}</strong>
          <span class="muted">{group.status==="skipped"?"Skipped":group.passed+"/"+group.jobs.length}</span>
          <span class="grow"></span>
        </button>
        {#if manual.length && !ci.pinned}
          <button class="button mini stage-act" data-tooltip={reason || "Run manual jobs"} disabled={!!reason} onclick={()=>request("playStage",detail.summary.key,manual)}>
            <Icon name="square-play" size={12}/>Run stage
          </button>
        {:else if approvals.length}
          {const approval = $derived(approvals[0])}
          <button class="button mini stage-act" disabled={!!approval.reason}
            data-tooltip={approval.reason || "Review deployment approval"} onclick={()=>request("approve",detail.summary.key,[approval.job])}>
            <Icon name="lock-open" size={12}/>Approve…
          </button>
        {/if}
      </div>
      {#if !closed}<div class="jobGroup">{#each group.jobs as job (job.key.id)}{@render row(job)}{/each}</div>{/if}
    {/each}
    <button class="button mini text" disabled={ci.historyState==="loading"} onclick={()=>ci.previousJobs()}>
      {ci.historyState==="loading"?"Loading previous jobs…":ci.historyState==="loaded"?"Refresh previous jobs":ci.historyState==="error"?"Retry loading previous jobs":"Show previous jobs"}
    </button>
    {#if ci.historyState==="loaded" && !detail.jobs.some(j=>j.retried)}<span class="muted">No previous jobs.</span>{/if}
    {#if detail.jobs.some(j => j.retried)}
      <div class="caption">Previous jobs</div>
      {#each detail.jobs.filter(j => j.retried) as job (job.key.id)}{@render row(job)}{/each}
    {/if}
  {:else}
    {#each detail.jobs as job (job.key.id)}{@render row(job)}{/each}
  {/if}
</div>
