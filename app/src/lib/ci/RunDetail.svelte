<script lang="ts">
  import { availableActions } from "./actions";
  import { tick } from "svelte";
  import type { CiState } from "./state.svelte";
  import type { Navigation, Popup, RequestAction } from "./view";
  import { runUrl } from "./view";
  import type { RunSummary } from "./types";
  import { ciDuration } from "./status";
  import Status from "./Status.svelte";
  import RunRef from "./RunRef.svelte";
  import JobList from "./JobList.svelte";
  import JobLog from "./JobLog.svelte";
  import Artifacts from "./Artifacts.svelte";
  import Icon from "../LucideIcon.svelte";
  import Spinner from "../Spinner.svelte";

  let { busy, ci, now, compact, back, popup, request, openHistory, openReview, openSource, openProvider, notify, full = $bindable() }:
    Navigation & { busy: boolean; ci: CiState; now: number; compact: boolean; back: () => void; popup: Popup; request: RequestAction;
      openProvider: (run?: RunSummary) => void; notify: (text: string) => void; full: boolean } = $props();
  const detail = $derived(ci.detail!);
  const run = $derived(detail.summary);
  const lab = $derived(run.key.target.provider === "gitlab");
  const failed = $derived(detail.jobs.find(j=>!j.retried && j.status==="failed"));
  const active = $derived(detail.jobs.filter(j=>!j.retried && j.status==="running").length);
  const attempt = $derived(ci.selected?.attempt ?? run.attempt ?? 1);
  const actions = $derived(availableActions(ci,busy,detail));
  const primary = $derived(actions[0]?.action);
  let log = $state<JobLog>();
  let card = $state<HTMLDivElement>();
  let hidden = $state(false);
  let problem = $state<{text: string; path?: string; line?: number} | null>(null);
  const selectedId = $derived(failed?.key.id);
  $effect(() => {
    void selectedId;
    problem = null;
  });
  $effect(() => {
    const node = card;
    if (!node) return;
    const obs = new IntersectionObserver(([entry])=>hidden=entry.intersectionRatio < .9, {threshold:.9});
    obs.observe(node);
    return () => obs.disconnect();
  });
  async function jump() {
    if (!failed) return;
    ci.selectJob(failed.key);
    await tick();
    log?.jump();
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); notify("Copied."); }
    catch { notify("Couldn’t copy to the clipboard."); }
  }
  function more(anchor: HTMLElement) {
    const target = run;
    const all = actions.find(item=>item.action==="rerunAll");
    popup(anchor, "Run actions", [
      ...(all && primary!=="rerunAll" ?
        [{kind:"item" as const, label:"Re-run all jobs", off:!!all.reason, detail:all.reason || undefined, run:()=>{if (run.attempt===target.attempt) request("rerunAll",target.key); else notify("The run has changed.");}}] : []),
      ...target.reviews.map(n=>({kind:"item" as const, label:(lab?"Open Merge Request !":"Open Pull Request #")+n,run:()=>openReview(n)})),
      {kind:"item",label:"Show commit in History",icon:"history",off:!target.sha,run:()=>openHistory(target.sha)},
      {kind:"item",label:lab?"Open on GitLab":"Open on GitHub",icon:"external-link",run:()=>openProvider(target)},
      {kind:"item",label:"Copy link",icon:"link",run:()=>copy(runUrl(target.key.target,target))}
    ]);
  }
</script>

{#if compact && !full}<button class="button small text return" onclick={back}><Icon name="arrow-left" size={14}/>All {lab?"pipelines":"runs"}</button>{/if}
<div class="scroll thin-scroll">
  <div class="flex toolbar">
    <strong>{lab?"Pipeline":run.workflow?.name ?? "Workflow"} #{run.number}</strong>
    {#if attempt>1}
      <button class="button mini text" aria-haspopup="menu" onclick={e=>popup(e.currentTarget,"Attempts",Array.from({length:attempt},(_,i)=>({
        kind:"item",label:"Attempt "+(attempt-i),checked:run.attempt===attempt-i,run:()=>ci.showAttempt(attempt-i)
      })))}>
        Attempt {run.attempt} <Icon name="chevron-down" size={12}/>
      </button>
    {/if}
    <span class="grow"></span>
    {#if ci.pinned}
      <button class="button small" onclick={()=>ci.showLatestAttempt()}>Latest attempt</button>
    {:else if primary==="cancelRun" || primary==="rerunFailed" || primary==="rerunAll" || primary==="runAgain"}
      <button class={["button small", { quiet: primary==="rerunFailed" }]} disabled={!!actions[0]?.reason} data-tooltip={actions[0]?.reason}
        onclick={()=>request(primary,run.key)}>
        <Icon name={primary==="cancelRun"?"circle-stop":"rotate-cw"} size={14}/>
        {primary==="cancelRun"?(lab?"Cancel pipeline":"Cancel run"):primary==="rerunFailed"?(lab?"Retry failed jobs":"Re-run failed jobs"):lab?"Run pipeline again":"Re-run all jobs"}
      </button>
    {/if}
    <button class="button small icon-only" aria-label="More actions" aria-haspopup="menu" onclick={e=>more(e.currentTarget)}><Icon name="ellipsis" size={16}/></button>
  </div>
  <h2>{run.title}</h2>
  <div class="flex meta">
    <Status status={run.status} raw={run.rawStatus} label/>
    <span>{ciDuration(run,now)}</span>
    {#if run.reviews.length}
      {#each run.reviews as number}
        <button class="sha" onclick={()=>openReview(number)}>{lab?"Merge request !":"Pull request #"}{number}</button>
      {/each}
    {:else}<span>{run.source.replaceAll("_"," ")}{run.actor?" by "+run.actor:""}</span>{/if}
    {#if run.createdAt}<time>{new Date(run.createdAt*1000).toLocaleString()}</time>{/if}
    <span class="flex ref-group"><RunRef {run}/>
      <button class="sha flex" data-tooltip="Show commit in History" onclick={()=>openHistory(run.sha)}><Icon name="git-commit-horizontal" size={15}/><code>{run.sha.slice(0,7)}</code></button>
    </span>
  </div>
  {#if ci.detailError}<div class="offline">{ci.detailError}</div>{/if}
  {#if failed}
    <div class="problem" bind:this={card}>
      <div class="flex">
        <Icon name="circle-x" size={15} color="var(--red)"/><strong>{failed.name} failed</strong><span class="grow"></span>
        <button class="button mini text jump" onclick={jump}>{problem?"Jump to error":"Show failed job"}</button>
        {#if problem}<button class="button small icon-only" aria-label="Copy error" onclick={()=>copy(problem!.text)}><Icon name="copy" size={14}/></button>{/if}
      </div>
      {#if problem?.path && problem.line}
        {const path = $derived(problem.path)}
        {const line = $derived(problem.line)}
        <button class="error-path" onclick={()=>openSource(path,line,run.sha)}><code>{path}:{line}</code></button>
      {/if}
      {#if problem}<span>{problem.text.split("\n").slice(-1)[0]}</span>{/if}
    </div>
  {:else if run.status==="running"}
    <div class="progress flex"><Spinner/>{active} running · {detail.jobs.filter(j=>!j.retried && j.status==="passed").length} passed</div>
  {/if}
  <JobList {busy} {ci} {detail} {now} {request}/>
  {#key run.status}<Artifacts {ci} runKey={run.key} {notify}/>{/key}
</div>
{#if ci.job}
  {#key ci.job.key.id}
    <JobLog bind:this={log} {busy} {openProvider} {ci} job={ci.job} {run} {request} {openHistory} {openSource} {popup} {notify}
      showJump={hidden} bind:full onProblem={(issue)=>{if(ci.job?.key.id===failed?.key.id) problem=issue;}}/>
  {/key}
{/if}
