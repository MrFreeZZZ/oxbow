<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // The search bar of Settings › Keyboard Shortcuts: words or keys pressed with Record Keys on,
  // only the changed commands, and Reset All.

  import { useRepoScope } from "./repoScope";
  import { keys } from "./keys";
  import { keySearch, searchKey } from "./settingsKeys.svelte";
  import { anyChanged, resetAllRequest } from "./shortcutEdit.svelte";

  /** No command matches the search. */
  const scope = useRepoScope();
  const { confirm } = scope;

  let { empty }: { empty: boolean } = $props();

  let keyField = $state<HTMLInputElement>();
</script>

<div class="key-tools">
  <label class={["key-search search-control", { recording: keySearch.record }]}>
    <LucideIcon name="search" size={13} />
    {#if keySearch.record}
      <input bind:this={keyField} aria-label="Press keys to find their command" placeholder="Press keys to find their command" value={keySearch.stroke ? keys(keySearch.stroke) : ""} onkeydown={searchKey} readonly />
    {:else}
      <input bind:this={keyField} type="search" aria-label="Search commands" placeholder="Search commands or keys" bind:value={keySearch.query} spellcheck="false" />
    {/if}
    {#if keySearch.query || keySearch.stroke}<button type="button" class="clear" onclick={() => { keySearch.query = ""; keySearch.stroke = null; }} aria-label="Clear the filter" data-tooltip="Clear the filter"><LucideIcon name="x" size={13} /></button>{/if}
  </label>
  <button
    class={["button pill", { on: keySearch.record }]}
    aria-pressed={keySearch.record}
    data-tooltip="Find a command by pressing its keys"
    onclick={() => {
      keySearch.record = !keySearch.record;
      keySearch.stroke = null;
      keySearch.query = "";
      requestAnimationFrame(() => keyField?.focus());
    }}
  >
    <LucideIcon name="keyboard" size={14} color="var(--icon)" />Record Keys
  </button>
  <button class={["button pill", { on: keySearch.changedOnly }]} aria-pressed={keySearch.changedOnly} onclick={() => (keySearch.changedOnly = !keySearch.changedOnly)} data-tooltip="Only the commands you gave your own keys">Changed</button>
  <span class="spacer"></span>
  <button class="button pill" disabled={!anyChanged()} onclick={() => void confirm.run(resetAllRequest())} data-tooltip={anyChanged() ? "Every command back to the keys it came with, as in VS Code" : "Every command has the keys it came with"}>
    <LucideIcon name="rotate-ccw" size={14} color="var(--icon)" />Reset All
  </button>
</div>
{#if empty}<p class="empty">{keySearch.changedOnly && !keySearch.query && !keySearch.stroke ? "Every command has the keys it came with, as in VS Code." : `No commands ${keySearch.stroke ? `with ${keys(keySearch.stroke)}` : `match “${keySearch.query.trim()}”`}.`}</p>{/if}

<style>
  /* Stays on top while the list scrolls under it. */
  .key-tools {
    position: sticky;
    top: -6px;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: -6px -30px 0 -28px;
    padding: 6px 30px 8px 28px;
    background: var(--win);
  }

  .key-search {
    width: 280px;
  }

  .key-search.recording input {
    caret-color: transparent;
  }

  .key-search input[type="search"] {
    caret-color: auto;
  }

  .pill.on {
    background: var(--accent-quiet);
    color: var(--accent-ink);
  }

  .pill {
    gap: 7px;
    padding: 0 14px 0 11px;
  }

  .spacer {
    flex-grow: 1;
    align-self: stretch;
  }

  .empty {
    margin: 0;
    padding: 8px 12px 0;
    font-size: var(--text-body);
    line-height: 1.4;
    color: var(--text2);
  }

  @container settings (width < 820px) {
    .key-tools {
      margin: -6px -14px 0;
      padding: 6px 14px 8px;
    }
  }

  @container settings (width < 920px) {
    .key-tools { flex-wrap: wrap; }

    .key-search {
      flex: 1 1 100%;
      width: auto;
      min-width: 0;
    }

    .spacer {
      display: none;
    }
  }
</style>
