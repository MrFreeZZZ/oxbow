<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import FileFilter from "./FileFilter.svelte";
  import FileListMode from "./FileListMode.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { showFileFilter, type FileFilterState } from "./fileFilter";
  import { fileListDefaults, type FileListVariant } from "./fileListSettings";

  let { variant, total, filter, onFilter, onFilterCleared, color, onkeydown, header, tools, children, collapsed = false,
    sharedMode = false, trigger = $bindable(), externalTrigger = false }: {
    variant: FileListVariant;
    total: number;
    filter: FileFilterState;
    onFilter: (state: FileFilterState) => void;
    onFilterCleared?: () => void;
    color?: number;
    onkeydown?: (event: KeyboardEvent) => void;
    header?: Snippet<[Snippet]>;
    tools?: Snippet;
    children: Snippet;
    collapsed?: boolean;
    sharedMode?: boolean;
    trigger?: Snippet;
    externalTrigger?: boolean;
  } = $props();

  let field = $state<FileFilter>();
  let button = $state<HTMLButtonElement>();
  let opened = $state(false);
  // Only collapse a row that can disappear completely. Shared actions or an
  // inline view menu would otherwise leave a mostly empty toolbar behind.
  const inlineMode = $derived(!header && !sharedMode);
  const persistent = $derived(!!tools || inlineMode);
  const visible = $derived(showFileFilter(total, filter, persistent || opened));

  // WebKit scrolls the focused input into view after painting its cleared value.
  // Restore a virtual row afterwards, unless the query or the owner changed again.
  let hadQuery = false;
  $effect(() => {
    const restore = hadQuery && !filter.text && onFilterCleared;
    hadQuery = !!filter.text;
    if (!restore) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore); });
    return () => cancelAnimationFrame(frame);
  });

  // History and Compare own their card headings outside the virtualized block.
  $effect(() => {
    if (!externalTrigger) return;
    trigger = visible ? undefined : reveal;
    return () => { trigger = undefined; };
  });

  export function focusControl() {
    if (field) field.focus();
    else button?.focus({ preventScroll: true });
  }

  export async function focus() {
    opened = true;
    await tick();
    field?.focus();
  }

  function change(state: FileFilterState) {
    // A small list can remount with a query while the graph is hidden.
    opened = true;
    onFilter(state);
  }

  function keydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !showFileFilter(total, filter, persistent)) {
      event.preventDefault();
      event.stopPropagation();
      opened = false;
      void tick().then(() => {
        const trigger = button;
        if (!trigger) return;
        trigger.classList.add("after-escape");
        trigger.addEventListener("blur", () => trigger.classList.remove("after-escape"), { once: true });
        trigger.focus({ preventScroll: true });
      });
    } else onkeydown?.(event);
  }
</script>

{#snippet reveal()}
  <button type="button" class="bar-button show-file-filter" title="Filter files" aria-label="Show file filter"
    bind:this={button} onclick={(event) => { event.stopPropagation(); void focus(); }}>
    <LucideIcon name="search" size={14} />
  </button>
{/snippet}

{#snippet controls()}
  {#if !externalTrigger && !visible && !collapsed}{@render reveal()}{/if}
  {#if !sharedMode}<FileListMode />{/if}
{/snippet}

<div class="file-list history-inline-files" class:rail={fileListDefaults.rail && variant !== "history" && variant !== "worktree" && !collapsed} data-file-list={variant}>
  <div class="history-file-list">
    {#if header}{@render header(controls)}{/if}
    {#if !collapsed && visible}
      <div class="tools">
        <FileFilter bind:this={field} {filter} onFilter={change} {color} onkeydown={keydown} />
        {@render tools?.()}
        {#if inlineMode}<FileListMode />{/if}
      </div>
    {/if}
    {#if !collapsed}{@render children()}{/if}
  </div>
</div>
