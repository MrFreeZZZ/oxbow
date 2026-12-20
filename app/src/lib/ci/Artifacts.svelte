<script lang="ts">
  import { untrack } from "svelte";
  import type { CiState } from "./state.svelte";
  import type { Artifact, RunKey } from "./types";
  import Icon from "../LucideIcon.svelte";
  import Spinner from "../Spinner.svelte";

  let { ci, runKey, notify }: { ci: CiState; runKey: RunKey; notify: (message: string) => void } = $props();
  let open = $state(false), busy = $state(""), failed = $state(false), retry = $state(0);
  let entries = $state.raw<Artifact[]>([]);
  const version = $derived([runKey.id, ci.detail?.summary.attempt, ci.detail?.summary.status].join(":"));
  $effect(() => {
    const attempt = ci.pinned;
    void version;
    const run = untrack(() => runKey);
    entries = [];
    void retry;
    if (attempt || ci.error) return;
    let active = true;
    failed = false;
    ci.api.ciArtifacts(run, attempt).then(items => { if (active) entries = items; },
      () => { if (active) failed = true; });
    return () => { active = false; };
  });
  async function save(item: Artifact) {
    busy = item.id;
    try {
      if (await ci.api.saveCiFile({kind:"artifact", key:runKey, id:item.id, name:item.name})) notify("Artifact saved.");
    } catch { notify("Couldn’t download the artifact. It may have expired."); }
    finally { busy = ""; }
  }
</script>

{#if failed}
  <button class="button small text" onclick={()=>retry++}>Retry loading artifacts</button>
{:else if entries.length}
  <button class="groupTitle flex artifacts-head" aria-expanded={open} onclick={()=>open=!open}>
    <Icon name={open?"chevron-down":"chevron-right"} size={13}/><Icon name="box" size={14}/>
    Artifacts <span class="muted">{entries.length}</span>
  </button>
  {#if open}
    <div class="artifacts-list">
      {#each entries as item (item.id)}
        <div class="artifact-row">
          <span class="grow truncate" data-tooltip={item.job || item.name}>{item.name}</span>
          <span class="muted">{item.expired ? "Expired" : item.size == null ? "" : item.size < 1048576 ? Math.ceil(item.size/1024)+" KB" : (item.size/1048576).toFixed(1)+" MB"}</span>
          <button class="button mini icon-only" disabled={!!busy || item.expired || !!ci.error} aria-label={"Download "+item.name} onclick={()=>save(item)}>
            {#if busy===item.id}<Spinner/>{:else}<Icon name="download" size={14}/>{/if}
          </button>
        </div>
      {/each}
    </div>
  {/if}
{/if}
