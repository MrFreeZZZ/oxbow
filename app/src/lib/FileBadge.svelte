<script lang="ts">
  import FileLineCounts from "./FileLineCounts.svelte";
  // The end of a row in a file list: a small badge and note for an unusual change (Image, Binary,
  // Large, +x, CRLF → LF, Renamed), otherwise the added and removed line counts.

  import type { FileChange } from "./types";
  import { fileBadge } from "./unusual";

  let { file, showRename = true, trimZero = false }: { file: FileChange; showRename?: boolean; trimZero?: boolean } = $props();

  const badge = $derived(fileBadge(file));
  const moveBadge = $derived(file.status === "copied" ? "Copied" : file.status === "renamed" && showRename ? "Renamed" : null);
</script>

{#if badge}
  <span class="badge" data-tooltip={badge.title}>{badge.badge}</span>
  <span class={["note", { warn: badge.warn }]}>{badge.note}</span>
{:else}
  {#if moveBadge}<span class="badge" data-tooltip={file.oldPath ? `From ${file.oldPath}` : undefined}>{moveBadge}</span>{/if}
  <FileLineCounts add={file.additions} del={file.deletions} {trimZero} />
{/if}

<style>
  .badge {
    height: 17px;
    padding: 0 6px;
    border-radius: var(--radius-s);
    background: var(--field);
    color: var(--text2);
    font-size: var(--text-caption);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .note {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .note.warn {
    color: var(--orange);
  }
</style>
