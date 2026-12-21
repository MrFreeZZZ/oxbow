<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount, untrack } from "svelte";
  import { modal } from "../modal";
  import { isImeEscape } from "../shortcuts";
  import Icon from "../LucideIcon.svelte";
  import { actionError, checkPlan, intentFor, type Decision, type Plan } from "./actions";
  import type { CiState } from "./state.svelte";
  import type { CiIntent, CiRef, WorkflowInput } from "./types";
  import type { Popup } from "./view";
  import { inputDefaults, refOptions, validateInputs, validateVariables, type Variable } from "./inputs";
  import RunRef from "./RunRef.svelte";
  import RefPicker from "./RefPicker.svelte";
  import VariableFields from "./VariableFields.svelte";
  import WorkflowForm from "./WorkflowForm.svelte";

  let {ci,plan,branch,popup,close,submit,openProvider}: {
    ci: CiState; plan: Plan; branch: string | null; popup: Popup; close: () => void;
    submit: (intent: CiIntent, decision?: Decision) => void; openProvider: () => void;
  } = $props();
  const {op,target,run,jobs} = untrack(()=>plan);
  const lab = target.provider === "gitlab";
  const provider = lab ? "GitLab" : "GitHub";
  const job = jobs[0];
  const deployment = job?.deployment;
  // Keep the confirmed target fixed, but show progress by other approvers.
  const pending = $derived(ci.detail?.jobs.find(j => j.key.id === job?.key.id &&
    j.deployment?.id === deployment?.id && j.deployment?.environment === deployment?.environment)?.deployment?.pending);
  const title = op==="new" ? (lab?"New pipeline":"Run workflow") :
    op==="cancelRun" ? (lab?"Cancel pipeline":"Cancel run") :
    op==="rerunFailed" ? (lab?"Retry failed jobs":"Re-run failed jobs") :
    op==="rerunAll" ? "Re-run all jobs" : op==="runAgain" ? "Run pipeline again" :
    op==="approve" ? "Approve "+deployment?.environment+" deployment" :
    op==="playStage" ? "Run stage "+job.stage : "Run "+job.name;
  const variables = op==="variables" || op==="playStage" || op==="new" && lab;
  const dispatch = op==="new" && !lab;
  const needsRef = op==="new" || op==="runAgain";
  let panel: HTMLDivElement;
  let rows = $state.raw<Variable[]>([]);
  let comment = $state("");
  let refs = $state.raw<CiRef[] | null>(null), reference = $state.raw<CiRef | null>(null);
  let refError = $state(""), schemaError = $state("");
  let workflowId = $state(untrack(()=>ci.filters.workflowId || ci.selected?.workflow?.id || ci.workflows[0]?.id));
  const workflow = $derived(ci.workflows.find(w=>w.id===workflowId));
  let schema = $state.raw<WorkflowInput[] | null>(null), values = $state.raw<Record<string,string>>({});
  const problem = $derived(checkPlan(ci,plan) || refError || schemaError ||
    (dispatch && !workflow ? "No workflow is available." : "") ||
    (variables ? validateVariables(rows) : dispatch && schema ? validateInputs(schema,values) : "") ||
    (new TextEncoder().encode(comment).length>4096 ? "The comment is too long." : ""));
  const disabled = $derived(!!problem || needsRef && !reference || dispatch && !schema);

  onMount(()=>{
    panel.querySelector<HTMLElement>("button:not(:disabled),input")?.focus();
    if (!needsRef) return;
    let active = true;
    const preferred = op==="runAgain" ? run?.refName : ci.filters.branch || branch;
    ci.api.ciRefs(target).then(items=>{
      if (!active) return;
      refs = items;
      const options = refOptions(items).filter(item=>!item.off);
      reference = options.find(({ref})=>ref.name===preferred &&
        (op==="runAgain" ? run?.refType==="unknown" || run?.refType===ref.kind : ref.kind==="branch"))?.ref ?? null;
      if (!options.length || (op==="runAgain" && !reference)) refError = "No unambiguous ref is available.";
    },err=>{ if (active) refError=actionError(err); });
    return ()=>{active=false;};
  });
  $effect(()=>{
    const ref = reference, id = workflow?.id;
    if (!dispatch || !ref || !id) return;
    let active = true;
    schema = null;
    schemaError = "";
    values = {};
    ci.api.ciWorkflowInputs(target,id,ref).then(inputs=>{
      if (!active) return;
      schema = inputs;
      values = inputDefaults(inputs);
    },err=>{if(active) schemaError = err==="unsupported" ? "This workflow can’t be started here on this ref." : actionError(err);});
    return ()=>{active=false;};
  });

  function send(decision?: Decision) {
    if (disabled || checkPlan(ci,plan,decision)) return;
    const fields = variables ? Object.fromEntries(rows.map(row=>[row.key,row.value])) : values;
    submit(intentFor(plan,fields,reference,dispatch ? workflow!.id : null,decision,comment),decision);
  }
  function escape(event: KeyboardEvent) {
    if (event.key!=="Escape" || isImeEscape(event) || document.querySelector('[role="menu"]:not([inert] *)') ||
        !panel?.getClientRects().length) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  }
</script>

<svelte:window onkeydowncapture={escape}/>
<div class="dim">
  <div class="sheet" bind:this={panel} {@attach fromAction(modal)} role="dialog" aria-modal="true" aria-label={title}>
    <h2 class="flex">
      <Icon name={op==="cancelRun"?"circle-stop":op==="approve"?"lock-open":op==="new"||variables?"square-play":"rotate-cw"} size={22}/>
      {title}{run && !variables && op!=="approve" ? " #"+run.number : ""}
    </h2>
    {#if op==="new"}
      {#if dispatch}
        <div class="field-row">
          <span class="field-label">Workflow</span>
          <button class="button picker" aria-haspopup="menu" disabled={!ci.workflows.length}
            onclick={e=>popup(e.currentTarget,"Workflow",ci.workflows.map(w=>({
              kind:"item",label:w.name,detail:w.path,checked:workflowId===w.id,run:()=>workflowId=w.id
            })))}>
            <span class="truncate">{workflow?.name || "Choose workflow…"}</span><Icon name="chevron-down" size={12}/>
          </button>
        </div>
      {/if}
      {#if refs}<RefPicker {refs} bind:reference {popup}/>{/if}
      {#if dispatch && schema}<WorkflowForm {schema} bind:values {popup}/>{/if}
      <div class="muted">{target.path} · {lab?".gitlab-ci.yml":workflow?.path ?? ""}</div>
    {:else if run}
      <div class="muted">{target.path} · {run.workflow?.name ?? "Pipeline"} #{run.number}{run.attempt ? " · Attempt "+run.attempt : ""}</div>
      {#if op==="approve" && deployment}
        <div>Protected environment <strong>{deployment.environment}</strong> requires approval for <strong>{job.name}</strong>. {#if pending != null}Remaining approvals: {pending}.{/if}</div>
      {:else if op==="playStage"}
        <div>Run {jobs.length} manual {jobs.length===1?"job":"jobs"} in sequence with the same variables. A failure stops the remaining requests.</div>
        <div class="stage-jobs-preview">{#each jobs as item}<span class="stage-job-chip">{item.name}</span>{/each}</div>
      {:else if op==="variables"}
        <div>Run this manual job with optional CI/CD variables.</div>
      {:else if op==="runAgain"}
        <div>Create a new pipeline at the current ref without copying variables. The commit may have changed.</div>
      {:else if op==="cancelRun"}
        <div>Do you really want to cancel this {lab?"pipeline":"run"}?</div>
      {:else if op==="rerunFailed"}
        <div>{lab?"Retry eligible failed and canceled jobs in this pipeline?":"Re-run failed jobs and any jobs that depend on them?"}</div>
      {:else}
        <div>Run all jobs again at this commit?</div>
      {/if}
      <div class="flex"><RunRef {run}/><code data-tooltip={run.sha}>{run.sha.slice(0,7)}</code>
        {#if reference && reference.sha!==run.sha} → <code data-tooltip={reference.sha}>{reference.sha.slice(0,7)}</code>{/if}
      </div>
    {/if}
    {#if variables}<VariableFields bind:rows/>{/if}
    {#if op==="approve"}
      <label class="field-row">Comment<input class="text-input" autocomplete="off" spellcheck="false" placeholder="Optional" bind:value={comment}/></label>
      <div class="muted">Approve only records your decision. Approve &amp; run also requests a start if all approvals are in place.</div>
    {/if}
    {#if problem}
      <div role="alert">{problem}</div>
      {#if refError || schemaError || dispatch && !workflow}
        <button class="button small text" onclick={openProvider}>Open on {provider}</button>
      {/if}
    {:else if needsRef && !refs || dispatch && reference && !schema}
      <div class="muted" role="status">{!refs?"Loading branches and tags…":"Loading workflow inputs…"}</div>
    {/if}
    <div class="flex foot">
      <button class="button" onclick={close}>{op==="cancelRun"?"Keep running":"Cancel"}</button>
      <span class="grow"></span>
      {#if op==="approve"}
        <button class="button danger-text" disabled={disabled || !!checkPlan(ci,plan,"reject")} onclick={()=>send("reject")}>Reject</button>
        <button class="button" {disabled} onclick={()=>send("approve")}>Approve only</button>
        <button class="button primary" {disabled} onclick={()=>send("approveRun")}>Approve &amp; run</button>
      {:else}
        <button class={["button primary", { danger: op==="cancelRun" }]} {disabled}
          onclick={()=>send()}>{op==="new"&&lab?"Run pipeline":op==="variables"?"Run job":op==="playStage"?"Run stage":title}</button>
      {/if}
    </div>
  </div>
</div>

<style>
  .sheet { overflow-wrap:anywhere; }
  .sheet > * { flex-shrink:0; }
  .sheet .foot { flex-wrap:wrap; gap:6px; }
  .sheet .picker { min-width:0; }
  .sheet:has(.danger-text) { width:min(500px,calc(100vw - 32px)); }
</style>
