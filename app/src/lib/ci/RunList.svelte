<script lang="ts">
  import { availableActions, stageActions } from "./actions";
  import { onMount, tick } from "svelte";
  import type { CiState } from "./state.svelte";
  import type { RunSummary } from "./types";
  import type { Popup, RequestAction } from "./view";
  import { relativeTime } from "../format";
  import { ciDuration, statusPresentation } from "./status";
  import type { MenuEntry } from "../Menu.svelte";
  import { sameRun } from "./selection";
  import { stages, type Stage } from "./stages";
  import Status from "./Status.svelte";
  import RunRef from "./RunRef.svelte";
  import Spinner from "../Spinner.svelte";

  let { busy, ci, now, compact, popup, request }: { busy: boolean; ci: CiState; now: number; compact: boolean; popup: Popup; request: RequestAction } = $props();
  const lab = $derived(ci.target?.provider === "gitlab");
  let list: HTMLDivElement;
  onMount(() => { list.scrollTop = ci.scrollTop; });
  export function focusSelected() {
    list?.querySelector<HTMLButtonElement>(".run-hit[aria-current=true]")?.focus();
  }
  const watched = new WeakMap<Element, { run: RunSummary; stop?: () => void }>();
  let observer: IntersectionObserver | undefined;
  function watch(node: HTMLElement, run: RunSummary) {
    if (!lab) return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        const row = watched.get(entry.target);
        if (!row) continue;
        if (entry.isIntersecting) row.stop ??= ci.watchStages(row.run);
        else { row.stop?.(); row.stop = undefined; }
      }
    });
    watched.set(node, { run });
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      watched.get(node)?.stop?.();
      watched.delete(node);
    };
  }
  let menuRequest = 0;
  async function stageMenu(anchor: HTMLElement, run: RunSummary, original: Stage) {
    const index = ++menuRequest;
    const selection = ci.selectRun(run.key);
    if (compact) ci.compactDetail = false;
    await selection;
    if (index!==menuRequest || !anchor.isConnected || !sameRun(ci.selected?.key ?? null,run.key)) return;
    const detail = ci.detail;
    const group = detail && sameRun(detail.summary.key,run.key)
      ? stages(detail.jobs,detail.stages).find(stage=>stage.name===original.name) : null;
    const entries: MenuEntry[] = [
      {kind:"header",label:original.name + " · " + (group?.passed ?? original.passed) + "/" + (group?.jobs.length ?? original.jobs.length)},
      ...(group ?? original).jobs.map(job=>({kind:"item" as const,label:job.name,keys:statusPresentation(job.status).label,
        icon:statusPresentation(job.status).icon,run:()=>ci.selectRun(run.key,job.key)}))
    ];
    if (detail && group) {
      const {manual,reason,approvals} = stageActions(ci,busy,detail,group.jobs);
      const actions: MenuEntry[] = [];
      if (manual.length) actions.push({kind:"item",label:"Run stage ("+manual.length+" manual)…",icon:"square-play",
        off:!!reason,detail:reason || undefined,run:()=>request("playStage",run.key,manual)});
      for (const {job,reason} of approvals) {
        actions.push({kind:"item",label:"Approve "+job.deployment!.environment+"…",icon:"lock-open",off:!!reason,
          detail:reason || undefined,run:()=>request("approve",run.key,[job])});
      }
      for (const job of group.jobs) {
        const retry = availableActions(ci,busy,detail,job).find(item=>item.action==="rerunJob");
        if (retry) actions.push({kind:"item",label:"Retry "+job.name,icon:"rotate-cw",off:!!retry.reason,
          detail:retry.reason || undefined,run:()=>request("rerunJob",run.key,[job])});
      }
      if (actions.length) entries.push({kind:"sep"},...actions);
    }
    popup(anchor,original.name,entries);
  }
  function navigate(e: KeyboardEvent, i: number) {
    const last = ci.visible.length - 1;
    const next = ({ ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: last } as Record<string, number>)[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const n = Math.min(last, Math.max(0, next));
    list.querySelectorAll<HTMLButtonElement>(".run-hit")[n]?.focus();
    if (!compact) void ci.selectRun(ci.visible[n].key);
  }
  const selectedId = $derived(ci.selected?.key.id);
  $effect(() => {
    const id = selectedId;
    if (id) void tick().then(() => list?.querySelector(".run-hit[aria-current=true]")?.scrollIntoView({block:"nearest"}));
  });
</script>

<div class="runs" aria-label="Run history">
  <div class="scroll thin-scroll" bind:this={list} onscroll={() => ci.scrollTop = list.scrollTop}>
    {#each ci.visible as run, i (run.key.id)}
      {const selected = $derived(run.key.id === ci.selected?.key.id)}
      {const duration = $derived(ciDuration(run, now))}
      {const groups = $derived(lab ? stages(ci.stagesFor(run)?.jobs ?? []) : [])}
      <div class={["run", { picked: !compact && selected }]} {@attach node => watch(node, run)}>
        <button class="run-hit" aria-label={run.title + " · " + statusPresentation(run.status).ariaLabel} aria-current={selected ? "true" : "false"}
          data-tooltip={run.title + " · " + duration} onclick={() => ci.selectRun(run.key)} onkeydown={e => navigate(e,i)}></button>
        <span class="summary">
          <span class="flex runline">
            <Status status={run.status} raw={run.rawStatus}/>
            <strong class="truncate">{run.title}</strong>
            {#if !["passed","canceled","skipped"].includes(run.status)}
              {const state = $derived(statusPresentation(run.status, run.rawStatus))}
              <span class="state" style:color={"var(--"+state.token+")"}>{state.label}</span>
            {/if}
            {#if duration !== "—"}<span class="duration">{duration}</span>{/if}
          </span>
          <span class="flex sub">
            <span class="run-id">{run.workflow?.name ?? ""} #{run.number}</span>
            <RunRef {run}/>
            {#if lab}
              <span class="mini-stages">
                {#each groups as group, index (group.name)}
                  {#if index}<span class="mini-conn"></span>{/if}
                  <button class="mini-stage-btn" aria-haspopup="menu" aria-label={group.name + " stage"} data-tooltip={group.name + " · " + group.passed + "/" + group.jobs.length}
                    onclick={e => stageMenu(e.currentTarget,run,group)}>
                    <Status status={group.status} size={12}/>
                  </button>
                {/each}
              </span>
            {:else}<span class="truncate">{run.source.replaceAll("_", " ")}</span>{/if}
            <span class="grow"></span>
            {#if run.createdAt}<span class="age">{relativeTime(run.createdAt, now)}</span>{/if}
          </span>
        </span>
      </div>
    {/each}
    {#if ci.hasMore}
      <div class="load-more-wrap">
        <button class="button small load-more" disabled={ci.loadingOlder} onclick={() => ci.loadOlder()}>
          {#if ci.loadingOlder}<Spinner size={13}/>Loading…{:else}Load older {lab ? "pipelines" : "runs"}{/if}
        </button>
      </div>
    {/if}
  </div>
</div>
