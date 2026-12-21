<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { CiState } from "./state.svelte";
  import type { CiIntent, CiStatus, RunSummary } from "./types";
  import type { Navigation, Popup, RequestAction } from "./view";
  import { ciPanels, runUrl } from "./view";
  import { statusPresentation } from "./status";
  import { isImeEscape } from "../shortcuts";
  import { resizeSplitter } from "../resizeSplitter";
  import Icon from "../LucideIcon.svelte";
  import Spinner from "../Spinner.svelte";
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import ReviewLoadNotice from "../ReviewLoadNotice.svelte";
  import RunList from "./RunList.svelte";
  import RunDetail from "./RunDetail.svelte";
  import RunActionSheet from "./RunActionSheet.svelte";
  import { checkPlan, executeOnce, intentFor, actionError, outcomeMessage, projectBlock, stale, type Decision, type Plan } from "./actions";
  import { revealResult, hasNavigated } from "./actionResult";
  import { useRepoScope } from "../repoScope";
  import { sameRun } from "./selection";
  import "./ci.css";

  let { ci, branch, openHistory, openReview, openSource }: Navigation & { ci: CiState; branch: string | null } = $props();
  let width = $state(900), ratio = $state(41.4), full = $state(false);
  let now = $state(Date.now() / 1000), message = $state("");
  let timeout: ReturnType<typeof setTimeout>;
  let menu = $state.raw<{anchor: HTMLElement; label: string; entries: MenuEntry[]} | null>(null);
  let list = $state<RunList>();
  let windowWidth = $state(window.innerWidth);
  const compact = $derived(width < 690 || windowWidth < 770);
  const expanded = $derived(full && !!ci.job);
  const panels = $derived(ciPanels(compact, ci.compactDetail, expanded));
  const lab = $derived(ci.target?.provider === "gitlab");
  const provider = $derived(lab ? "GitLab" : "GitHub");
  const noun = $derived(lab ? "pipelines" : "runs");
  const running = $derived(ci.summary?.running ?? 0);
  const filters = $derived(ci.filters);
  const count = $derived(ci.failures.length);
  const age = $derived(ci.updatedAt ? Math.max(0, Math.floor(now - ci.updatedAt/1000)) : null);
  const statuses = $derived<CiStatus[]>(lab ? ["running","failed","warning","waiting","manual","queued","passed","canceled","skipped"] :
    ["running","failed","queued","passed","canceled","waiting","skipped"]);
  const branches = $derived([...new Set(ci.runs.map(r => r.refName).filter(Boolean))].sort((a,b) => a===branch ? -1 : b===branch ? 1 : a.localeCompare(b)));
  onMount(() => {
    const timer = setInterval(() => now = Date.now()/1000, 1000);
    return () => { clearInterval(timer); clearTimeout(timeout); };
  });
  const popup: Popup = (anchor, label, entries) => menu = {anchor,label,entries};
  function closeMenu() {
    const anchor = menu?.anchor;
    menu = null;
    if (anchor?.isConnected) anchor.focus({preventScroll:true});
  }
  function notify(text: string) {
    message = text;
    clearTimeout(timeout);
    timeout = setTimeout(() => message = "", 4000);
  }
  function openProvider(run?: RunSummary) {
    if (!ci.target) return;
    const url = runUrl(ci.target,run);
    void (lab ? ci.api.openGitLab(url) : ci.api.openGitHub(url)).catch(() => notify("Couldn’t open " + provider + "."));
  }
  async function back() {
    ci.compactDetail = false;
    await tick();
    list?.focusSelected();
  }
  function escape(event: KeyboardEvent) {
    if (event.key!=="Escape" || event.defaultPrevented || isImeEscape(event) || event.repeat ||
        !compact || !ci.compactDetail || full || !scope.isActive() || menu || dialog ||
        document.querySelector('[role="menu"]:not([inert] *),[aria-modal="true"]:not([inert] *)')) return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
    event.preventDefault();
    void back();
  }
  function split(e: PointerEvent | KeyboardEvent) {
    const start = ratio;
    const resize = (delta: number) => ratio = Math.max(25,Math.min(70,start + delta*100/width));
    if ("pointerId" in e) resizeSplitter(e,resize,()=>{});
    else if (e.key==="ArrowLeft" || e.key==="ArrowRight") {e.preventDefault();resize(e.key==="ArrowLeft"?-12:12);}
  }
  const scope = useRepoScope();
  let dialog = $state.raw<Plan | null>(null);
  let busy = $state(false), issue = $state("");
  let mounted = true;
  let generation = 0;
  onMount(()=>()=>{mounted=false;});
  $effect(()=>{
    void ci.target;
    generation++;
    menu = dialog = null;
    busy = false;
    issue = message = "";
  });
  $effect(()=>{
    if (!scope.isActive()) menu = dialog = null;
  });
  function close() {
    menu = dialog = null;
  }
  const request: RequestAction = (op,key,jobs=[]) => {
    const target = ci.target;
    if (!target || busy || dialog || !scope.isActive()) return;
    const run = key ? ci.detail?.summary : undefined;
    if (key && (!run || !sameRun(run.key,key))) return notify(stale);
    const plan = {op,target,run,jobs};
    const problem = checkPlan(ci,plan);
    if (problem) return notify(problem);
    if (op==="rerunJob" || op==="playJob" || op==="cancelJob") void execute(plan,intentFor(plan));
    else dialog = plan;
  };
  async function execute(plan: Plan, intent: CiIntent, decision?: Decision) {
    if (busy || !scope.isActive() || checkPlan(ci,plan,decision)) return;
    close();
    busy = true;
    issue = message = "";
    const token = generation;
    const before = ci.position();
    const current = ()=>mounted && token===generation && ci.target===plan.target && scope.isActive();
    try {
      const result = await executeOnce(plan.target,()=>ci.api.ciExecute(plan.target,intent));
      if (!current()) return;
      if (!result) return notify("Another request is in progress.");
      const text = outcomeMessage(plan,result,decision);
      if (result.stopped || result.approvedOnly || result.uncertain) issue = text;
      else notify(text);
      if (hasNavigated(before,ci.position())) {
        await ci.refresh();
        return;
      }
      const note = await revealResult(ci,plan,result,current);
      if (current() && note && !issue) notify(text+note);
    } catch (reason) {
      if (!current()) return;
      issue = actionError(reason);
      if (reason==="stale") await ci.refresh();
    } finally {
      if (token===generation) busy = false;
    }
  }
</script>

<svelte:window bind:innerWidth={windowWidth} onkeydown={escape}/>
<section class={["ci-view", { expanded }]} aria-label={ci.label} bind:clientWidth={width}>
  <div class="ci-shell">
    <div class="header">
      <Icon name={lab ? "git-graph" : "square-play"} size={17}/><h1>{ci.label}</h1>
      {#if ci.targets.length > 1}
        <button class="button small filter" aria-haspopup="menu" onclick={e=>popup(e.currentTarget,"CI project",ci.targets.map(t=>({
          kind:"item",label:t.host+"/"+t.path,checked:ci.target===t,run:()=>ci.choose(t)
        })))}>
          <span class="truncate">{ci.target?.path || "Choose project…"}</span><Icon name="chevron-down" size={12}/>
        </button>
      {:else if ci.target}
        <span class="project muted truncate" data-tooltip={ci.target.host+"/"+ci.target.path}>{ci.target.path}</span>
      {/if}
      <span class="grow"></span>
      {#if ci.error && ci.updatedAt}<span class="offline"><Icon name="cloud-off" size={13}/>Updates paused</span>
      {:else if age !== null}<span class="fresh muted">{ci.loading ? "Updating…" : age ? "Updated "+age+"s ago" : "Updated just now"}</span>{/if}
      <button class="button small icon-only" aria-label="Refresh" disabled={ci.loading} onclick={()=>ci.refresh()}>
        {#if ci.loading}<Spinner size={15}/>{:else}<Icon name="refresh-cw" size={15}/>{/if}
      </button>
      {#if ci.target}
        <button class="button small" disabled={!!projectBlock(ci,busy) || !ci.updatedAt} data-tooltip={projectBlock(ci,busy)} onclick={()=>request("new")}>
          <Icon name={lab?"plus":"square-play"} size={14}/>{lab?"New pipeline":"Run workflow"}
        </button>
      {/if}
    </div>
    {#if ci.target && ci.runs.length}
      <div class="filters">
        {#if !lab}
          <button class="button small filter" aria-haspopup="menu" onclick={e=>popup(e.currentTarget,"Workflow",[
            {kind:"item",label:"All workflows",checked:!filters.workflowId,run:()=>ci.setFilters({workflowId:""})},
            ...ci.workflows.map(w=>({kind:"item" as const,label:w.name,checked:filters.workflowId===w.id,run:()=>ci.setFilters({workflowId:w.id})}))
          ])}><Icon name="square-play" size={14}/><span class="truncate">{ci.workflows.find(w=>w.id===filters.workflowId)?.name ?? "All workflows"}</span><Icon name="chevron-down" size={12}/></button>
        {/if}
        <button class="button small filter" aria-haspopup="menu" onclick={e=>popup(e.currentTarget,"Branch",["",...branches].map(b=>({
          kind:"item",label:b||"All branches",checked:filters.branch===b,keys:b && b===branch?"HEAD":undefined,run:()=>ci.setFilters({branch:b})
        })))}>
          <Icon name="git-branch" size={14}/><span class="truncate">{filters.branch || "All branches"}</span><Icon name="chevron-down" size={12}/>
        </button>
        <button class="button small filter" aria-haspopup="menu" onclick={e=>popup(e.currentTarget,"Status",[
          {kind:"item",label:"All statuses",checked:!filters.status,run:()=>ci.setFilters({status:""})},
          ...statuses.map(s=>({kind:"item" as const, label:statusPresentation(s).label,icon:statusPresentation(s).icon,checked:filters.status===s,run:()=>ci.setFilters({status:s})})),
          {kind:"sep"},{kind:"item",label:"Latest failures",checked:filters.status==="latest",run:()=>ci.setFilters({status:"latest"})}
        ])}>
          <Icon name="activity" size={14}/>{filters.status==="latest"?"Latest failures":filters.status?statusPresentation(filters.status).label:"All statuses"}<Icon name="chevron-down" size={12}/>
        </button>
        {#if running}
          <button class={["button small chip", { quiet: filters.status==="running" }]} aria-pressed={filters.status==="running"} onclick={()=>ci.setFilters({status:filters.status==="running"?"":"running"})}>
            <Spinner size={12}/>Running <span class="chip-n">{running}</span>
          </button>
        {/if}
        {#if count}
          <button class={["button small chip", { quiet: filters.status==="latest" }]} data-tooltip="Latest failures in loaded history" aria-pressed={filters.status==="latest"} onclick={()=>ci.setFilters({status:filters.status==="latest"?"":"latest"})}>
            <span class="fail-dot"></span>Latest failures <span class="chip-n">{count}</span>
          </button>
        {/if}
        {#if Object.values(filters).some(Boolean)}<button class="button small text" onclick={()=>ci.clearFilters()}>Clear</button>{/if}
        <span class="grow"></span>
        <div class="search-control" data-tooltip={"Search loaded "+noun}>
          <Icon name="search" size={14}/>
          <input aria-label={"Filter "+noun} placeholder={"Filter "+noun} value={filters.query} oninput={e=>ci.setFilters({query:e.currentTarget.value})}/>
          {#if filters.query}<button aria-label="Clear search" onclick={()=>ci.setFilters({query:""})}><Icon name="x" size={13}/></button>{/if}
        </div>
      </div>
    {/if}
    {#if ci.error && ci.target}
      <ReviewLoadNotice issues={[{section:"Live updates",state:"unavailable",message:ci.error}]} {provider} busy={ci.loading} retry={()=>ci.refresh()} open={()=>openProvider()}/>
    {/if}
    {#if !ci.target}
      <div class="empty">{#if ci.targets.length}<b>Choose a project to view CI</b>{/if}{ci.error}</div>
    {:else if !ci.visible.length}
      <div class="empty">
        {#if ci.loading}<Spinner size={20}/>Loading {noun}…
        {:else if ci.runs.length}
          <b>No matching {noun}</b><button class="button small" onclick={()=>ci.clearFilters()}>Clear filters</button>
          {#if ci.hasMore}<button class="button small" disabled={ci.loadingOlder} onclick={()=>ci.loadOlder()}>Load older {noun}</button>{/if}
        {:else if !ci.error}
          <b>No {noun} yet</b>{lab?"Add .gitlab-ci.yml to this project.":"Add a workflow in .github/workflows."}
          <button class="button small" onclick={()=>openProvider()}>Open on {provider}</button>
        {/if}
      </div>
    {:else}
      <div class={["panes", { compact }]} style:--ratio={ratio+"%"}>
        {#if panels.list}
          <RunList bind:this={list} {ci} {now} {compact} {popup} {request} {busy}/>
        {/if}
        {#if panels.detail}
          <div class="detail">
            {#if !compact}
              <button class="vertical-splitter" aria-label="Resize run list" onpointerdown={split} onkeydown={split} ondblclick={()=>ratio=41.4}></button>
            {/if}
            {#if ci.detail}
              {#key ci.detail.summary.key.id + ":" + ci.pinned}
                <RunDetail {ci} {now} {compact} {back} {popup} {request} {busy} {openHistory} {openReview} {openSource} {openProvider} {notify} bind:full/>
              {/key}
            {:else}
              <div class="empty">
                {#if compact}<button class="button small text" onclick={back}>All {noun}</button>{/if}
                {#if ci.detailError}{ci.detailError}<button class="button small" onclick={()=>ci.refresh()}>Retry</button>
                {:else}<Spinner size={20}/>Loading jobs…{/if}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </div>
  {#if dialog}
    {const plan = $derived(dialog)}
    <RunActionSheet {ci} {plan} {branch} {popup} {close} openProvider={()=>openProvider(plan.run)}
      submit={(intent,decision)=>execute(plan,intent,decision)}/>
  {/if}
  {#if menu}<Menu {...menu} anchored onClose={closeMenu}/>{/if}
  {#if issue}
    <div class="toast issue" role="alert">
      <span>{issue}</span>
      <button class="button mini" disabled={ci.loading} onclick={()=>{issue="";void ci.refresh();}}>Refresh</button>
      <button class="button mini" onclick={()=>openProvider(ci.detail?.summary)}>Open on {provider}</button>
      <button class="button mini icon-only" aria-label="Dismiss" onclick={()=>issue=""}><Icon name="x" size={12}/></button>
    </div>
  {:else if message}<div class="toast" role="status">{message}</div>{/if}
</section>

<style>
  .ci-view > .issue { flex-wrap:wrap; max-height:60vh; overflow:auto; overflow-wrap:anywhere; }
</style>
