<script lang="ts">
  import { scopeIcon, scopeLabel, type WorkingScope } from "./customComparison";
  import Menu from "./Menu.svelte";
  let { anchor, selected, onPick, onClose }: {
    anchor: HTMLElement; selected: WorkingScope; onPick: (scope: WorkingScope) => void; onClose: () => void;
  } = $props();
  const scopes: WorkingScope[] = ["allChanges", "stagedOnly"];
</script>

<Menu {anchor} anchored label="Working Copy" entries={scopes.map(scope => ({
  kind: "item" as const, label: scopeLabel(scope), icon: scopeIcon(scope),
  checked: selected === scope, run: () => onPick(scope),
}))} {onClose}/>
