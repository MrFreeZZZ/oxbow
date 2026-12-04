<script lang="ts">
  import { toggleFilePane } from "./filePaneMode";
  import { filePaneMode, prefs } from "./prefs.svelte";
  import FileFilter from "./FileFilter.svelte";

  let { filter = $bindable(), color, showFilter = true }: { filter: string; color: number; showFilter?: boolean } = $props();

  const mode = $derived.by(filePaneMode);
  const files = $derived(mode !== "diff");
  const diff = $derived(mode !== "files");
  const filesLabel = $derived(files ? "Hide File List" : "Show File List");
  const diffLabel = $derived(diff ? "Hide Diff" : "Show Diff");

  function toggle(pane: "files" | "diff") {
    const next = toggleFilePane(filePaneMode(), pane);
    if (next === "both") void prefs.reset("oxbow.diff.panes");
    else void prefs.set("oxbow.diff.panes", { fileListHidden: next === "diff", diffHidden: next === "files" });
  }
</script>

{#if !files && showFilter}
  <div class="filter"><FileFilter bind:value={filter} {color} /></div>
{/if}
<button type="button" aria-label={filesLabel} title={filesLabel} aria-expanded={files} onclick={() => toggle("files")}>
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="2" />
    {#if files}<path class="pane-fill" d="M7 3H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h3Z" />{:else}<path d="M7 3v10" />{/if}
  </svg>
</button>
<button type="button" aria-label={diffLabel} title={diffLabel} aria-expanded={diff} onclick={() => toggle("diff")}>
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="2" />
    {#if diff}<path class="pane-fill" d="M9 3h3a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9Z" />{:else}<path d="M9 3v10" />{/if}
  </svg>
</button>

<style>
  .filter {
    display: flex;
    width: clamp(112px, 16cqw, 190px);
    padding-inline-end: var(--space-2);
    margin-inline-end: var(--space-1);
    border-inline-end: 1px solid var(--sep);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    border-radius: var(--radius-s);
    color: var(--text2);
  }
  button:hover {
    background: var(--field);
    color: var(--text);
  }
  .icon {
    width: 15px;
    height: 15px;
  }
  .pane-fill {
    fill: currentColor;
    stroke: none;
  }
</style>
