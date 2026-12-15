<script>
  import Frame from "@preview/Frame.svelte";
  import SettingsRow from "@lib/SettingsRow.svelte";
  import Menu from "@lib/Menu.svelte";
  import { prefRow } from "@lib/settingsModel.svelte";
  import { prefs } from "@lib/prefs.svelte";

  let { state: mode } = $props();
  let menu = $state(null);
  let editing = $state(null);
  const key = "oxbow.windows.repositoryTabs";
  const row = prefRow(key, "Show repository tabs", "switch", { sub: "Display a tab for each open repository." });

  function close() {
    menu?.anchor?.focus();
    menu = null;
  }
</script>

<Frame title="Windows" state={mode} settings>
  <div class="settings-panel">
    <SettingsRow {row} changed={prefs.changed(key)} bind:editing menuOn={!!menu}
      onMenu={(x, y, anchor) => menu = { x, y, anchor }} />
  </div>
  {#if menu}
    <Menu x={menu.x} y={menu.y} label="Setting actions" onClose={close}
      entries={[{ kind: "item", label: "Reset Setting", off: !prefs.changed(key), run: () => prefs.reset(key) }]} />
  {/if}
</Frame>
