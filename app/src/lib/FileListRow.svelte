<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLAttributes, HTMLButtonAttributes } from "svelte/elements";
  import { changeBadge } from "./changesList";
  import FileBadge from "./FileBadge.svelte";
  import HistoryIcon from "./HistoryIcon.svelte";
  import PathName from "./PathName.svelte";
  import { fileListDefaults } from "./fileListSettings";
  import { listView } from "./listView.svelte";
  import type { FileChange } from "./types";
  import type { FileFilterTarget } from "./fileFilter";

  let { fileKey, selected = false, target, change, counts = !!change, checkbox, metadata, actions, preview,
    row, identity, strong, class: className, ...attrs }: {
    fileKey: string;
    selected?: boolean;
    target: FileFilterTarget;
    change?: FileChange;
    counts?: boolean;
    row?: HTMLAttributes<HTMLDivElement>;
    checkbox?: Snippet;
    metadata?: Snippet;
    actions?: Snippet;
    preview?: Snippet;
    identity?: Snippet;
    strong?: boolean;
  } & HTMLButtonAttributes = $props();
  const title = $derived("objectId" in target ? target.objectId
    : target.oldPath ? `${target.oldPath} → ${target.path}` : target.path);
  const grouped = $derived(!!row || !!checkbox || !!actions);
</script>

{#snippet main()}
  <button type="button" class={[grouped ? "name diff-list-row-control" : "file diff-list-row diff-list-file diff-list-row-control", className]}
    data-file-focus={fileKey} aria-current={selected ? "true" : undefined} data-tooltip={title} {...attrs}>
    <span class="file-mainline">
      {#if identity}
        {@render identity()}
      {:else if "path" in target}
        <HistoryIcon path={target.path} />
        <PathName path={target.path} nameFirst {strong} folders={!listView.tree && fileListDefaults.folders} />
      {:else}
        <span class="mono">{target.objectId}</span>
      {/if}
      {@render metadata?.()}
      {#if change}
        {#if counts}<FileBadge file={change} showRename={false} trimZero={fileListDefaults.trimZero} />{/if}
        {const badge = $derived(changeBadge[change.status])}
        <span class="diff-list-badge {badge.tone}" data-tooltip={badge.title}>{badge.text}</span>
      {/if}
    </span>
    {#if preview}<span class="file-preview">{@render preview()}</span>{/if}
  </button>
{/snippet}

{#if grouped}
  <div {...row} class={["diff-list-row diff-list-file", row?.class]} class:open={selected} data-file-row>
    {@render checkbox?.()}
    {@render main()}
    {@render actions?.()}
  </div>
{:else}
  {@render main()}
{/if}
