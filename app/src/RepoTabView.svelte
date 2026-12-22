<script lang="ts">
  import { releaseDraft } from "./lib/commitDrafts.svelte";
  import { prefs } from "./lib/prefs.svelte";
  import { syncTabFilters } from "./lib/textFilters";
  import App from "./App.svelte";
  import { onMount, untrack, type ComponentProps } from "svelte";
  import WordPopover from "./lib/WordPopover.svelte";
  import { createRepoScope, provideRepoScope, type RepoScope } from "./lib/repoScope";
  import type { Gone } from "./lib/types";
  import type { OpenFrom, OpenTab } from "./lib/repoTabs";

  let { register, tab, cold = false, active, blocked, launched, openPath, closeTab, lostTab, tabStrip, showHome, homePanel = false, stepRepoTab, jumpRepoTab, folderEditorName, sideHidden = $bindable() }: {
    register: (scope: RepoScope, screen: App) => () => void;
    tab: OpenTab | null;
    cold?: boolean;
    active: boolean;
    blocked: boolean;
    launched: boolean;
    openPath?: (path: string, from: OpenFrom) => Promise<void>;
    closeTab?: () => Promise<void>;
    lostTab?: (gone: Gone) => Promise<void>;
    tabStrip?: ComponentProps<typeof App>["tabStrip"];
    showHome?: () => void;
    homePanel?: boolean;
    stepRepoTab?: ComponentProps<typeof App>["stepRepoTab"];
    jumpRepoTab?: ComponentProps<typeof App>["jumpRepoTab"];
    folderEditorName: string | null | undefined;
    sideHidden: boolean;
  } = $props();

  let mounted = true;
  const scope = createRepoScope(untrack(() => tab?.id ?? null), () => mounted && active && !blocked);
  provideRepoScope(scope);

  // Snapshot defaults once per tab, even if Settings loads after the tab mounts.
  let initialized = false;
  $effect.pre(() => {
    if (!prefs.loaded) return;
    const rules = prefs.get("oxbow.diff.textFilters");
    untrack(() => {
      syncTabFilters(scope.textSelection, rules, initialized ? undefined : prefs.get("oxbow.diff.defaultTextFilters"));
      initialized = true;
    });
  });

  // A close confirmation can temporarily block every tab without hiding this one.
  $effect.pre(() => {
    if (tab && !active) untrack(() => scope.oplog.deactivate());
  });

  let screen: App;
  onMount(() => {
    const unregister = register(scope, screen);
    return () => {
      mounted = false;
      unregister();
      if (tab) releaseDraft(tab.repo.path);
    };
  });
</script>

<div class={["repo-tab-view", { active }]} hidden={!active} inert={!active || blocked}
  id={tab ? `repo-panel-${tab.id}` : homePanel ? "repo-panel-home" : undefined}
  role={tab || homePanel ? "region" : undefined} aria-label={tab?.repo.name ?? (homePanel ? "Oxbow Home" : undefined)}>
  <App bind:this={screen} cold={cold && !active} openedTab={tab ?? undefined} {launched} {openPath} {closeTab} {lostTab} {tabStrip} {showHome} {stepRepoTab} {jumpRepoTab} {folderEditorName} bind:sideHidden />
  <WordPopover />
</div>

<style>
  .repo-tab-view.active { display: contents; }
</style>
