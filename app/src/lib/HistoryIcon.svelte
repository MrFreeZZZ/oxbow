<script lang="ts">
  import assets from "virtual:history-icon-assets";
  import { materialFileIcon, materialFolderIcon, materialIconSource } from "./historyIcons";

  let { path, folderOpen }: { path: string; folderOpen?: boolean } = $props();
  const folder = $derived(folderOpen !== undefined);
  const icon = $derived(folderOpen === undefined ? materialFileIcon(path, false) : materialFolderIcon(path, folderOpen, false));
  const lightIcon = $derived(folderOpen === undefined ? materialFileIcon(path, true) : materialFolderIcon(path, folderOpen, true));

  function source(id: string) {
    return assets[materialIconSource(id)];
  }
</script>

<span class="history-icon" class:history-file-icon={!folder} class:history-folder-icon={folder}
  data-folder-icon={folder ? icon : undefined} aria-hidden="true">
  <img src={source(icon)} class:dark={icon !== lightIcon} alt="" draggable="false" />
  {#if icon !== lightIcon}
    <img src={source(lightIcon)} class="light" alt="" draggable="false" />
  {/if}
</span>

<style>
  .history-icon {
    --icon-size: var(--fl-icon);
    display: block;
    flex: none;
    width: var(--icon-size);
    height: var(--icon-size);
  }
  .history-folder-icon { --icon-size: calc(var(--fl-icon) + 2px); }
  img { display: block; width: 100%; height: 100%; }
  img.light, :global(:root[data-theme="light"]) img.dark { display: none; }
  :global(:root[data-theme="light"]) img.light { display: block; }
</style>
