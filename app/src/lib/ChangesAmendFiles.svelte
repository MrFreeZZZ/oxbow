<script lang="ts">
  import type { FileChange } from "./types";
  import { changeBadge as badge } from "./changesList";
  import PathName from "./PathName.svelte";

  let { files, total, opened, expanded = true, onToggle, onOpen, onKeyDown, onKeyUp }: {
    files: FileChange[]; total: number; opened: string | null;
    expanded?: boolean; onToggle?: () => void;
    onOpen: (path: string) => void; onKeyDown?: (event: KeyboardEvent) => void; onKeyUp?: (event: KeyboardEvent) => void;
  } = $props();
  const help = "Files of the commit Amend replaces: they stay in it, with the staged changes added";
</script>

<!-- Amend: the commit it replaces keeps its files, and the staged ones join them. -->
{#if onToggle}
  <button class="button mini text disclosure" type="button" aria-expanded={expanded} disabled={!total} title={help} onclick={onToggle}>
    <svg class="icon" class:shut={!expanded} viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6 8 9.5 11.5 6" /></svg>
    From last commit <span>{total.toLocaleString()}</span>
  </button>
{:else}
  <div class="from-last" title={help}>
    <span class="grow">From last commit</span><span class="n">{total}</span>
  </div>
{/if}
{#if expanded}
  {#if onToggle && !files.length}<p class="no-match">No files from the last commit match the filter.</p>{/if}
  {#each files as file (file.path)}
    {@const b = badge[file.status]}
    {@const open = opened === file.path}
    <div class="file diff-list-row diff-list-file">
      <button class="name diff-list-row-control" onkeydown={onKeyDown} onkeyup={onKeyUp} onclick={() => onOpen(file.path)} aria-current={open ? "true" : undefined} title="{file.path} · its changes in the last commit">
        <span class="diff-list-badge {b.tone}" title={b.title}>{b.text}</span>
        <PathName path={file.path} />
      </button>
    </div>
  {/each}
{/if}

<style>
  .from-last {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 24px;
    margin-top: 2px;
    padding: 0 var(--space-2) 0 22px;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .n {
    font-weight: 400;
  }
  .disclosure {
    gap: 5px;
    margin-left: -4px;
    padding-left: 4px;
    font-size: var(--text-caption);
  }
  .disclosure .icon {
    width: 14px;
    height: 14px;
  }
  .disclosure .shut {
    transform: rotate(-90deg);
  }
  .disclosure span, .no-match {
    color: var(--text2);
  }
  .no-match {
    margin: var(--space-1) 0;
    font-size: var(--text-caption);
  }
  .grow {
    flex-grow: 1;
    min-width: 0;
  }
  .file {
    position: relative;
  }
  .name {
    flex-grow: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .name { cursor: var(--changes-row-cursor, default); }
</style>
