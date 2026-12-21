<script lang="ts">
  import { availableActions } from "./actions";
  import { tick, untrack, onMount } from "svelte";
  import Icon from "../LucideIcon.svelte";
  import Spinner from "../Spinner.svelte";
  import FollowSwitch from "../FollowSwitch.svelte";
  import FindField from "../FindField.svelte";
  import { findPattern } from "../consoleView";
  import { resizeSplitter } from "../resizeSplitter";
  import { pressed } from "../shortcuts";
  import { useRepoScope } from "../repoScope";
  import { ciDuration, statusPresentation } from "./status";
  import Status from "./Status.svelte";
  import LogViewer from "./LogViewer.svelte";
  import { decodeLog, hasStepLogs, stepLog, type LogProblem } from "./logText";
  import { logMatches, logReader } from "./logPosition";
  import type { CiState } from "./state.svelte";
  import type { CiJob, LogWindow, RunSummary } from "./types";
  import type { Navigation, Popup, RequestAction } from "./view";

  let { busy, ci, openProvider, job, run, request, openHistory, openSource, popup, notify, showJump, full = $bindable(), onProblem }:
    Pick<Navigation, "openHistory" | "openSource"> & {
      busy: boolean; ci: CiState; openProvider: (run: RunSummary) => void; job: CiJob; run: RunSummary; request: RequestAction; popup: Popup;
      notify: (message: string) => void; showJump: boolean; full: boolean; onProblem: (issue: LogProblem | null) => void;
    } = $props();

  const scope = useRepoScope();
  let viewer = $state<LogViewer>(), field = $state<FindField>();
  let shell: HTMLDivElement, expand: HTMLButtonElement, searchButton: HTMLButtonElement;
  let height = $state(0), wrap = $state(true), follow = $state(true), searching = $state(false);
  let find = $state({text:"",matchCase:false}), index = $state(0), chosen = $state<number>();
  let output = $state.raw<LogWindow>(), error = $state(""), retry = $state(0), saving = $state(false);
  let pendingJump = false;

  const lab = $derived(run.key.target.provider === "gitlab");
  const liveJob = $derived(job.status === "running");
  const inactive = $derived(["queued","skipped","manual","waiting"].includes(job.status));
  const runAction = $derived(ci.detail && availableActions(ci,busy,ci.detail)[0]);
  const primary = $derived(runAction?.action);
  const actions = $derived(ci.detail ? availableActions(ci,busy,ci.detail,job) : []);
  const retryJob = $derived(actions.find(a=>a.action==="rerunJob"));
  const cancelJob = $derived(actions.find(a=>a.action==="cancelJob"));
  const approve = $derived(actions.find(a=>a.action==="approve"));
  const play = $derived(actions.find(a=>a.action==="playJob"));
  const sha = $derived(run.sha);
  const all = $derived(decodeLog(output?.text ?? "",sha));
  const steps = $derived(job.steps);
  const canSplit = $derived(!lab && hasStepLogs(all,steps));
  const step = $derived(canSplit ? chosen ?? steps.findIndex(s=>s.status==="failed" || s.status==="running") : -1);
  const data = $derived(step < 0 ? all : stepLog(all,steps,step));
  const live = $derived(liveJob && (step < 0 || steps[step]?.status === "running"));
  const compact = $derived(!all.text && !full && !height && !error && !["manual","waiting"].includes(job.status));
  const skipped = $derived((output?.skippedLines ?? 0) + (all.boundaries[step]?.line ?? 0));

  function message(reason: unknown) {
    switch (reason) {
      case "forbidden": case "signedOut": return "You don’t have access to this job log.";
      case "notFound": return liveJob ? "Output isn’t available yet." : "This log has expired or is no longer available.";
      case "offline": return "Offline. Check your connection and try again.";
      case "rateLimited": return "The provider’s request limit was reached.";
      default: return "Couldn’t load the job log.";
    }
  }

  // A refresh replaces the job object even when the selection is unchanged.
  // Subscribe to the identity and status, and only poll while running.
  const identity = $derived(JSON.stringify(job.key));
  const restored = untrack(() => ci.restoredLog?.identity === identity ? ci.restoredLog : undefined);
  onMount(() => {
    ci.restoredLog = undefined;
    if (restored) {
      wrap = restored.wrap;
      follow = restored.follow;
      chosen = restored.step;
      full = restored.full;
    }
    const capture = () => ({
      identity, line: viewer?.readingLine(), step: chosen, follow, wrap, full,
      focused: !!shell?.contains(document.activeElement)
    });
    ci.captureLog = capture;
    return () => { if (ci.captureLog === capture) ci.captureLog = undefined; };
  });
  const status = $derived(job.status);
  const refresh = $derived(liveJob ? ci.updatedAt : null);
  $effect(() => {
    void identity;
    void status;
    void retry;
    if (inactive || !scope.isActive()) return;
    const key = untrack(() => job.key);
    let active = true;
    const read = logReader(key, () => active ? ci.job?.key : undefined, (k,cursor) => ci.api.ciLog(k,cursor), result => {
      error = "";
      if (result.text !== output?.text || result.skippedLines !== output.skippedLines || result.truncated !== output.truncated) {
        output = result;
      }
      if (status === "failed") onProblem(all.problem);
      if (pendingJump) void jump();
    }, reason => {
      if (["stale", "signedOut", "forbidden", "notFound"].includes(String(reason))) {
        output = undefined;
        searching = false;
        find = { text:"", matchCase:false };
        onProblem(null);
      }
      error = message(reason);
    });
    $effect(() => {
      void refresh;
      untrack(() => void read());
    });
    return () => { active = false; };
  });

  const pattern = $derived(findPattern(find.text,find.matchCase));
  const hits = $derived(pattern ? logMatches(data.text,find.text,find.matchCase) : null);
  const count = $derived(hits?.count ?? 0);
  const at = $derived(count ? Math.min(index,count - 1) : 0);
  const model = {
    get find() { return find; },
    set find(value: typeof find) { find = value; index = 0; if (value.text) follow = false; },
    get found() { return {count,at}; },
    findStep(by: number) { if (count) index = (at + by + count) % count; }
  };

  function selectStep(value: number) {
    chosen = value;
    model.find = {...find,text:""};
    follow = true;
  }
  function showSteps(anchor: HTMLElement) {
    popup(anchor,"Job steps",[
      {kind:"item",label:"All steps ("+steps.length+")",checked:step===-1,run:()=>selectStep(-1)},
      ...steps.map((s,i)=>({
        kind:"item" as const, label:s.name, icon:statusPresentation(s.status).icon, checked:i===step,
        keys:ciDuration(s), detail:statusPresentation(s.status,s.rawStatus).label,
        off:!canSplit, tooltip:canSplit ? undefined : "Step boundaries are unavailable in this log.",
        run:()=>selectStep(i)
      }))
    ]);
  }
  function clearSearch() {
    searching = false;
    model.find = {...find,text:""};
  }
  export async function jump() {
    pendingJump = !output;
    if (pendingJump) return;
    if (data.error < 0 && all.error >= 0) chosen = -1;
    follow = false;
    clearSearch();
    await tick();
    viewer?.jump();
  }
  async function search(open: boolean) {
    if (open) { searching = true; follow = false; }
    else clearSearch();
    await tick();
    if (open) field?.focus();
    else searchButton?.focus();
  }
  async function toggleFull() {
    full = !full;
    await tick();
    expand?.focus({preventScroll:true});
  }
  function key(e: KeyboardEvent) {
    if (!scope.isActive() || e.defaultPrevented || e.isComposing || e.keyCode === 229 || !shell?.getClientRects().length) return;
    if (document.querySelector('[role="menu"]:not([inert] *),[aria-modal="true"]:not([inert] *)')) return;
    if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true]') && !shell.contains(e.target)) return;
    if (pressed("find",e) && data.text) {
      e.preventDefault();
      e.stopPropagation();
      void search(true);
    } else if (e.key==="Escape" && (searching || full)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (searching) void search(false);
      else void toggleFull();
    }
  }
  function resize(e: PointerEvent | KeyboardEvent) {
    const start = shell.clientHeight, limit = shell.parentElement!.clientHeight - 120;
    const move = (delta: number) => height = Math.max(130, Math.min(limit,start-delta));
    if ("pointerId" in e) resizeSplitter(e,move,()=>{},"y");
    else if (e.key==="ArrowUp" || e.key==="ArrowDown") { e.preventDefault(); move(e.key==="ArrowUp" ? -16 : 16); }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(data.text);
      notify(output?.truncated ? "Visible log window copied." : step >= 0 ? "Step output copied." : "Log copied.");
    } catch { notify("Couldn’t copy to the clipboard."); }
  }
  async function save() {
    saving = true;
    try {
      if (await ci.api.saveCiFile({kind:"log",key:job.key})) notify("Log saved.");
    } catch { notify("Couldn’t save the job log."); }
    finally { saving = false; }
  }
</script>

<svelte:window onkeydowncapture={key}/>
<div class="logpane" class:full class:compact-empty={compact} class:auto={!height && !full && !compact}
  bind:this={shell} style:--logsize={height ? height+"px" : "clamp(170px, 32%, 350px)"}>
  {#if !full}
    <button class="divider" aria-roledescription="separator" data-tooltip="Resize log" aria-label="Resize log"
      onpointerdown={resize} onkeydown={resize} ondblclick={()=>height=0}></button>
  {/if}
  <div class="logtools flex">
    {#if full}<Status status={job.status} raw={job.rawStatus}/>{:else}<Icon name="square-terminal" size={15}/>{/if}
    <strong class="truncate" data-tooltip={job.name}>{full ? "#"+run.number+" · " : ""}{job.name}</strong>
    {#if full}
      {const state = $derived(statusPresentation(job.status,job.rawStatus))}
      <span class="state" style:color={"var(--"+state.token+")"}>{state.label}</span>
    {/if}
    <div class="grow"></div>
    {#if full && !ci.pinned}
      {#if primary==="cancelRun" || primary==="rerunFailed" || primary==="rerunAll" || primary==="runAgain"}
        <button class="button mini" data-tooltip={runAction?.reason} disabled={!!runAction?.reason} onclick={()=>request(primary,run.key)}>
          <Icon name={primary==="cancelRun" ? "circle-stop" : "rotate-cw"} size={13}/>
          {primary==="cancelRun" ? (lab?"Cancel pipeline":"Cancel run") : primary==="rerunFailed" ? (lab?"Retry failed jobs":"Re-run failed jobs") : lab?"Run pipeline again":"Re-run all jobs"}
        </button>
      {/if}
      {#if retryJob}
        <button class="button mini" data-tooltip={retryJob.reason} disabled={!!retryJob.reason} onclick={()=>request("rerunJob",run.key,[job])}>
          <Icon name="rotate-cw" size={13}/>{lab?"Retry job":"Re-run job"}
        </button>
      {/if}
      {#if cancelJob}
        <button class="button mini" data-tooltip={cancelJob.reason} disabled={!!cancelJob.reason} onclick={()=>request("cancelJob",run.key,[job])}>
          <Icon name="circle-stop" size={13}/>Cancel job
        </button>
      {/if}
    {/if}
    {#if live && data.text}
      <FollowSwitch following={follow} title="Follow output" onclick={()=>{follow=!follow; if (follow) clearSearch();}} />
    {/if}
    {#if all.error>=0 && (full || showJump)}
      <button class="button mini jump-log" onclick={jump}><Icon name="arrow-down" size={13} color="var(--red)"/>Jump to error</button>
    {/if}
    <button class="button small icon-only" aria-label="Wrap lines" data-tooltip="Wrap lines" aria-pressed={wrap} onclick={()=>wrap=!wrap}><Icon name="wrap-text" size={15}/></button>
    <button class="button small icon-only" bind:this={searchButton} aria-label="Find in log" data-tooltip="Find in log" disabled={!data.text} aria-pressed={searching} onclick={()=>search(!searching)}><Icon name="search" size={15}/></button>
    <button class="button small icon-only" aria-label="Copy log" data-tooltip={output?.truncated?"Copy visible log window":step>=0?"Copy step output":"Copy log"} disabled={!data.text} onclick={copy}><Icon name="copy" size={15}/></button>
    <button class="button small icon-only" aria-label="Save log" data-tooltip="Save full job log" disabled={!all.text || saving} onclick={save}><Icon name="download" size={15}/></button>
    <button class="button small icon-only" bind:this={expand} aria-label={full?"Restore log":"Expand log"} data-tooltip={full?"Restore log":"Expand log"} onclick={toggleFull}><Icon name={full?"minimize-2":"maximize-2"} size={15}/></button>
  </div>
  {#if error}
    <div class="stepbar flex"><span class="muted">{error}</span><button class="button mini text" onclick={()=>retry++}>Retry</button></div>
  {/if}
  {#if output?.truncated}
    <div class="stepbar muted">Log truncated · Showing output from line {output.skippedLines+1}. Save for the full log.</div>
  {/if}
  {#if !lab && steps.length && all.text}
    <div class="stepbar flex">
      <button class="button mini text" aria-haspopup="menu" onclick={e=>showSteps(e.currentTarget)}>
        <Status status={steps[step]?.status ?? job.status} size={12}/>
        <span class="truncate">{step < 0 ? "All steps ("+steps.length+")" : "Step "+(step+1)+"/"+steps.length+" "+steps[step].name}</span>
        <Icon name="chevron-down" size={12}/>
      </button>
    </div>
  {/if}
  {#if data.text}
    {#if searching}
      <div class="find flex"><FindField {model} bind:this={field} label="Find in log"/>
        <button class="button small icon-only" aria-label="Close search" onclick={()=>search(false)}><Icon name="x" size={14}/></button>
      </div>
    {/if}
    {#key step}
      <LogViewer bind:this={viewer} initialLine={restored?.step===chosen?restored?.line:undefined} restoreFocus={restored?.focused} {data} {pattern} hit={hits?.at(at)?.from} {wrap} {live} {searching} bind:follow {openSource} {openHistory}
        name={"Job output · "+job.name} {sha} {skipped}/>
    {/key}
  {:else if !error}
    <div class="empty compact">
      {#if job.deployment?.rejected || job.status==="waiting" || job.status==="manual"}
        {#if job.deployment?.rejected}
          <span>Deployment rejected. A new deployment is required.</span>
        {:else if approve}
          <span>{approve.reason || "Approval required."}</span>
          <button class="button small quiet" data-tooltip={approve.reason} disabled={!!approve.reason} onclick={()=>request("approve",run.key,[job])}>
            <Icon name="lock-open" size={14}/>Approve deployment…
          </button>
        {:else if play}
          <span>{play.reason || "Ready to run manually."}</span>
          <div class="flex">
            <button class="button small" data-tooltip={play.reason} disabled={!!play.reason} onclick={()=>request("playJob",run.key,[job])}>Run job</button>
            <button class="button small text" data-tooltip={play.reason} disabled={!!play.reason} onclick={()=>request("variables",run.key,[job])}>With variables…</button>
          </div>
        {:else}
          <span>{job.status==="waiting" ? "Approval required." : "This job can’t be started here."}</span>
        {/if}
        {#if !approve && !play}
          <button class="button small text" onclick={()=>openProvider(run)}>Open on {lab?"GitLab":"GitHub"}</button>
        {/if}
      {:else if job.status==="skipped"}This job was skipped.
      {:else if job.status==="queued"}{run.status==="queued" ? "Waiting for a runner…" : "Waiting for earlier jobs…"}
      {:else if !output}<Spinner size={15}/>Loading job output…
      {:else if live}Waiting for output…
      {:else}No output available.
      {/if}
    </div>
  {/if}
</div>
