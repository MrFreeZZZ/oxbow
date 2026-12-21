<script module lang="ts">
  function loadIcons() {
    return Promise.all([import("./historyIcons"), import("virtual:history-icon-assets")]);
  }
  let icons = $state.raw<Awaited<ReturnType<typeof loadIcons>>>();
  let loading: Promise<void> | undefined;
  function ensureIcons() {
    loading ??= loadIcons().then(value => { icons = value; }, () => { loading = undefined; });
  }
</script>

<script lang="ts">
  let { path, folderOpen }: { path: string; folderOpen?: boolean } = $props();
  const folder = $derived(folderOpen !== undefined);
  ensureIcons();
  const theme = $derived(icons?.[0]);
  const icon = $derived(folderOpen === undefined ? theme?.materialFileIcon(path, false) : theme?.materialFolderIcon(path, folderOpen, false));
  const lightIcon = $derived(folderOpen === undefined ? theme?.materialFileIcon(path, true) : theme?.materialFolderIcon(path, folderOpen, true));
</script>

<span class={["history-icon", { "history-file-icon": !folder, "history-folder-icon": folder }]} data-folder-icon={folder ? icon : undefined} aria-hidden="true">
  {#if icons && theme && icon && lightIcon}
    {const assets = $derived(icons[1])}
    <img src={assets.default[theme.materialIconSource(icon)]} class={{ dark: icon !== lightIcon }} alt="" draggable="false" />
    {#if icon !== lightIcon}
      <img src={assets.default[theme.materialIconSource(lightIcon)]} class="light" alt="" draggable="false" />
    {/if}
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
