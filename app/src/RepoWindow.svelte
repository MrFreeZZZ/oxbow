<script lang="ts">
  import { listen } from "@tauri-apps/api/event";
  import { getCurrentWindow, type CloseRequestedEvent } from "@tauri-apps/api/window";
  import { ask, message } from "@tauri-apps/plugin-dialog";
  import { onDestroy, onMount, tick, type Snippet } from "svelte";
  import type App from "./App.svelte";
  import RepoTabView from "./RepoTabView.svelte";
  import RepoTabStrip, { type ProjectTabActions } from "./lib/RepoTabStrip.svelte";
  import { api, apiForSession, settings, type RepoProject, type RepoSessionId } from "./lib/api";
  import { setBackgroundContext } from "./lib/background.svelte";
  import { keepCommitMessage, keepMessagesForRestart, rememberCommitForm } from "./lib/commitDrafts.svelte";
  import { closeWarning, confirmDraftClose, restartProblem } from "./lib/favorites/drafts";
  import { themeStore } from "./lib/themeStore.svelte";
  import { FIRST_HISTORY_PAGE } from "./lib/historyLoad.svelte";
  import type { RepoScope } from "./lib/repoScope";
  import { loadDetailsChrome } from "./lib/detailsChrome.svelte";
  import { nextTabNumberPhase, TAB_NUMBER_DELAY, type TabNumberPhase } from "./lib/repoTabNumbers";
  import { projectForPath, visibleRepoTabs, type OpenRepoProject } from "./lib/repoProjects";
  import type { MenuEntry } from "./lib/Menu.svelte";
  import { prefs } from "./lib/prefs.svelte";
  import { DIALOG_IN_THE_WAY, isPending, readTabLayout, removeSavedWorktree, RepoTabs, saveTabLayout, type OpenFrom, type ShownTab, type TabLayout } from "./lib/repoTabs";
  import { settleReviewSaves } from "./lib/reviewSaves";
  import { REPOSITORY_TAB_TAGS_GROUP } from "./lib/settingsNavigation";
  import { mac, type ShortcutId } from "./lib/shortcuts";
  import type { Gone } from "./lib/types";
  import { beforeUpdateRestart } from "./lib/updateRestart.svelte";
  import { updates } from "./lib/updates.svelte";

  let tabsEnabled = $state(false);
  let preparing = $state(0);
  let finishing = 0;
  let localClose = $state(false);
  const blocked = $derived(preparing !== 0 || localClose);
  let tabs = $state.raw<readonly ShownTab[]>([]);
  let projects = $state.raw<readonly OpenRepoProject[]>([]);
  let savedProjects = $state.raw<RepoProject[]>([]);
  const visibleTabs = $derived(visibleRepoTabs(tabs, projects));
  const reopeningProjects = new Set<string>();
  let activeId = $state<RepoSessionId | null>(null);
  let highlightedId = $state<RepoSessionId | null>(null);
  const openingTab = $derived(tabs.find(tab => tab.id === highlightedId && isPending(tab)));
  let home = $state<"closed" | "open" | "selected">("closed");
  const showingHome = $derived(home === "selected");
  let launched = $state(false);
  const main = getCurrentWindow().label === "main";
  let sideHidden = $state(false);
  let folderEditorName = $state<string | null>();
  $effect(() => {
    if (!prefs.get("oxbow.windows.showOpenInEditor")) return;
    let current = true;
    void api.folderEditorName(prefs.get("oxbow.openIn.editor")).catch(() => null).then((name) => {
      if (current) folderEditorName = name;
    });
    return () => { current = false; };
  });
  let recentViews = $state.raw<RepoSessionId[]>([]);
  const screens = new Map<RepoSessionId | null, { screen: App; scope: RepoScope }>();
  function register(scope: RepoScope, screen: App) {
    screens.set(scope.id, { screen, scope });
    return () => { screens.delete(scope.id); };
  }

  $effect(() => {
    if (showingHome || activeId === null) {
      setBackgroundContext("", null);
      return;
    }
    const tab = tabs.find(item => item.id === activeId);
    if (!tab) {
      setBackgroundContext("", null);
      return;
    }
    const path = tab.repo.canonicalPath;
    const tagId = projectForPath(projects, path)?.color ?? prefs.repositoryTabTag(path);
    const tagHex = tagId ? prefs.repositoryTabTagStyle(tagId).color : null;
    setBackgroundContext(path, tagHex);
  });

  onDestroy(() => setBackgroundContext("", null));

  const activeScreen = () => screens.get(showingHome ? null : activeId)?.screen;
  const draftSaves = () => [...screens.values()].map(({ scope }) => scope.draftSaves);
  const noDialog = () => (activeScreen()?.canSwitch() ?? true) &&
    !document.querySelector('[aria-modal="true"]:not([hidden] *)');
  const canSwitch = () => !blocked && noDialog();
  const report = (error: unknown) => activeScreen()?.fileOpenError(String(error));

  function openTabInFileManager(tab: ShownTab) {
    void manager.openFolder(tab, (id, path) => id === null
      ? api.openInFileManager(path)
      : apiForSession(id).openInFileManager()).catch(report);
  }

  let numberPhase = $state<TabNumberPhase>("idle");
  let numberTimer: ReturnType<typeof setTimeout> | undefined;
  function setNumberPhase(next: TabNumberPhase) {
    if (next === numberPhase) return;
    clearTimeout(numberTimer);
    numberTimer = undefined;
    numberPhase = next;
    if (next !== "waiting") return;
    numberTimer = setTimeout(() => {
      numberTimer = undefined;
      if (numberPhase === "waiting") numberPhase = "showing";
    }, TAB_NUMBER_DELAY);
  }
  function onTabModifier(event: KeyboardEvent) {
    if (!tabsEnabled || visibleTabs.length < 2 || !canSwitch()) return setNumberPhase("idle");
    const type = event.type === "keyup" ? "keyup" : "keydown";
    setNumberPhase(nextTabNumberPhase(numberPhase, event, type, mac));
  }
  onDestroy(() => clearTimeout(numberTimer));
  $effect(() => {
    if (!tabsEnabled || visibleTabs.length < 2) setNumberPhase("idle");
  });

  const favoriteDrafts = () => [...screens.values()].map(({ scope }) => scope.favorites.drafts);
  function beforeCloseBatch(ids: readonly RepoSessionId[]) {
    const drafts = ids.flatMap(id => {
      const tab = screens.get(id);
      return tab ? [tab.scope.favorites.drafts] : [];
    });
    return confirmDraftClose(drafts, text =>
      ask(text, { title: "Unsaved Favorites", kind: "warning", okLabel: "Discard", cancelLabel: "Cancel" }));
  }

  async function tabDraftProblem(id: RepoSessionId) {
    const scope = screens.get(id)?.scope;
    const tab = tabs.find(tab => tab.id === id);
    if (!tab) return null;
    const { path, name } = tab.repo;
    const busy = () => scope?.activity.hasQueuedChange
      ? `Oxbow can’t close ${name} while a Pull or Push is waiting.` : null;
    const queued = busy();
    if (queued) return queued;
    const commit = keepCommitMessage(path);
    scope?.draftSaves.retry();
    const [conflict, review] = await Promise.all([scope?.draftSaves.settle(3000), settleReviewSaves(3000, path)]);
    return commit ?? conflict ?? review ?? busy();
  }

  let eventsReady: Promise<void>;
  const manager = new RepoTabs({
    open: async (path, answer) => {
      await eventsReady;
      return api.openRepoTab(path, answer);
    },
    history: (id) => apiForSession(id).history(FIRST_HISTORY_PAGE),
    activate: (id) => apiForSession(id).activateRepoTab(),
    publish: (id) => apiForSession(id).activateRepoTab(true),
    close: (id) => apiForSession(id).closeRepo(true),
    closeBatch: (ids, active, previous, project) => api.closeRepoTabs(ids, active, previous, project),
    updateProjects: api.updateRepoProjects,
  }, {
    show(next, active, highlighted, nextProjects) {
      if (main && launched && tabsEnabled && (active !== activeId || next.length !== tabs.length
        || nextProjects !== projects || next.some((tab, i) => tab.id !== tabs[i].id))) {
        saveTabLayout(next, manager.layoutActive, undefined, nextProjects);
      }
      if (active !== activeId || tabs !== next) {
        const open = new Set(next.filter(tab => !isPending(tab)).map(tab => tab.id));
        recentViews = [...new Set([...(active === null ? [] : [active]), ...recentViews, ...open])]
          .filter(id => open.has(id)).slice(0, 5);
      }
      tabs = next;
      projects = nextProjects;
      activeId = active;
      highlightedId = highlighted;
    },
    repoSelected() {
      if (showingHome) home = "open";
    },
    showHome() { home = "selected"; },
    releaseProject(id) { void api.releaseRepoProject(id).catch(report); },
    restoreProjects: reclaimProjects,
    restored: {
      live: () => true,
      trust: askOpenTrust,
      reopened: (id, repo) => screens.get(id)?.screen.reopenTab(id, repo),
      fail: async (_path, error) => { await tick(); report(error); },
    },
    canSwitch,
    switchProblem: () => noDialog() ? null : DIALOG_IN_THE_WAY,
    beforeCloseBatch,
    beforeClose: async (id) => {
      const problem = await tabDraftProblem(id);
      if (problem) throw new Error(problem);
      if (!noDialog()) throw new Error(DIALOG_IN_THE_WAY);
      return !preparing;
    },
    async whileClosing(run) {
      localClose = true;
      try { await run(); }
      finally { localClose = false; }
    },
    notice: (notice) => {
      void tick().then(() => {
        if (notice.event === "menu-command") {
          if (blocked) return;
          if (showingHome) return activeScreen()?.fromMenu(notice.payload as ShortcutId);
        }
        screens.get(notice.session)?.screen.notice(notice);
      });
    },
  });

  function askOpenTrust(...args: Parameters<OpenFrom["trust"]>) {
    return activeScreen()?.askOpenTrust(...args) ?? Promise.resolve(null);
  }
  function openPath(path: string, from: OpenFrom) {
    const source = activeScreen();
    return manager.open(path, {
      ...from,
      trust: askOpenTrust,
      fail: async (folder, error) => {
        await tick();
        if (source && source === activeScreen()) await from.fail(folder, error);
        else report(error);
      },
    }).catch(report);
  }

  function projectOpenSource(): OpenFrom {
    return {
      live: () => tabsEnabled && !preparing,
      trust: askOpenTrust,
      reopened: (id, repo) => screens.get(id)?.screen.reopenTab(id, repo),
      fail: async (_path, error) => { await tick(); report(error); },
    };
  }

  let projectsRead = 0;
  async function refreshProjects() {
    const request = ++projectsRead;
    const next = await api.listRepoProjects();
    if (request === projectsRead) savedProjects = next;
  }

  async function createProject(path: string) {
    const id = crypto.randomUUID();
    if (!canSwitch() || !(await api.claimRepoProject(id)).owned) return;
    try {
      if (tabsEnabled && canSwitch()) {
        await manager.putProject({
          id, name: "", color: prefs.repositoryTabTag(path) ?? "blue", paths: [path], collapsed: false,
        });
      }
      if (manager.projects.some(project => project.id === id)) return id;
    } finally {
      if (!manager.projects.some(project => project.id === id)) await api.releaseRepoProject(id);
    }
  }

  async function reopenProject(project: RepoProject) {
    if (!canSwitch() || reopeningProjects.has(project.id)) return;
    const existing = manager.projects.find(item => item.id === project.id);
    if (existing) {
      const tab = tabs.find(tab => tab.repo.canonicalPath === existing.paths[0]);
      if (tab) await manager.activate(tab.id);
      return;
    }
    reopeningProjects.add(project.id);
    let claimed = false;
    try {
      const claim = await api.claimRepoProject(project.id, true, true);
      claimed = claim.owned;
      if (claim.project && !await manager.reopenProject(claim.project, projectOpenSource())) {
        report(new Error("Couldn’t open every repository in the project."));
      }
    } catch (error) {
      report(error);
    } finally {
      reopeningProjects.delete(project.id);
      if (claimed && !manager.projects.some(item => item.id === project.id)) {
        await api.releaseRepoProject(project.id).catch(report);
      }
    }
  }

  async function openIntoProject(id: string, path: string) {
    let canonical: string | undefined;
    await manager.open(path, { ...projectOpenSource(), opened: repo => { canonical = repo.canonicalPath; } });
    if (canonical && manager.projects.some(project => project.id === id)) await manager.moveIntoProject(canonical, id, null);
  }

  function removeFromProject(path: string) {
    const project = projectForPath(manager.projects, path);
    if (!project) return Promise.resolve();
    const end = tabs.findIndex(tab => tab.repo.canonicalPath === project.paths.at(-1));
    return manager.moveIntoProject(path, null, tabs[end + 1]?.repo.canonicalPath ?? null);
  }

  async function ungroupProject(id: string) {
    if (!canSwitch()) return;
    await api.deleteRepoProject(id);
    await manager.ungroupProject(id);
  }

  async function deleteProject(project: RepoProject) {
    if (!canSwitch()) return;
    const name = project.name || "this project";
    if (!await ask(`Do you really want to delete ${name}?`, {
      title: "Delete Project", kind: "warning", okLabel: "Delete", cancelLabel: "Cancel",
    })) return;
    if (manager.projects.some(item => item.id === project.id)) await manager.closeProject(project.id, true);
    else await api.deleteRepoProject(project.id);
  }

  async function reclaimProjects(layout: TabLayout): Promise<TabLayout> {
    if (!layout.projects?.length) return layout;
    const claimed: OpenRepoProject[] = [];
    const paths = new Set(layout.paths);
    const canonical = new Set(layout.paths.map(path => layout.canonicalPaths?.[path] ?? path));
    for (const project of layout.projects) {
      try {
        const claim = await api.claimRepoProject(project.id, false, layout.catalogProjects);
        if (!claim.owned) continue;
        const restored = { ...(claim.project ?? project), collapsed: project.collapsed };
        claimed.push(restored);
        for (const path of restored.paths) {
          if (!canonical.has(path)) paths.add(path);
        }
      } catch (error) {
        report(error);
      }
    }
    if (!layout.catalogProjects && claimed.length) {
      try {
        const projects = claimed.map(({ collapsed: _collapsed, ...project }) => project);
        await api.updateRepoProjects({ kind: "update", projects, removed: [] });
      } catch (error) {
        await Promise.all(claimed.map(project => api.releaseRepoProject(project.id).catch(report)));
        throw error;
      }
    }
    return { ...layout, paths: [...paths], projects: claimed, catalogProjects: true };
  }

  const projectActions: ProjectTabActions = {
    create: path => createProject(path).catch(error => { report(error); return undefined; }),
    edit(id, fields) {
      const project = manager.projects.find(item => item.id === id);
      if (!project) return;
      const name = fields.name?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, "").trim();
      void manager.editProject(id, name === undefined ? fields : { ...fields, name }).catch(report);
    },
    toggle: id => {
      const selector = `[data-strip-item="p:${id}"] button`;
      const hadFocus = document.activeElement?.matches(selector);
      return manager.toggleProject(id, showingHome).then(async () => {
        await tick();
        if (hadFocus && document.activeElement === document.body) document.querySelector<HTMLButtonElement>(selector)?.focus();
      }).catch(report);
    },
    moveTab: (path, project, before) => manager.moveIntoProject(path, project, before).catch(report),
    move: (id, before) => manager.moveProject(id, before).catch(report),
    remove: path => void removeFromProject(path).catch(report),
    openRepository: (id, path) => void openIntoProject(id, path).catch(report),
    reopen: project => void reopenProject(project).catch(report),
    ungroup: id => void ungroupProject(id).catch(report),
    close: id => void manager.closeProject(id, false).catch(report),
    delete: project => void deleteProject(project).catch(report),
  };

  export function openTabs() { return tabs; }
  export function activeTab() { return activeId; }
  export const openRepository = (path: string) => activeScreen()?.startup(path);
  export const activateTab = (id: RepoSessionId) => manager.activate(id).catch(report);
  export const closeTab = (id: RepoSessionId) => manager.close(id).catch(report);
  const moveTab = (id: RepoSessionId, to: number) => manager.move(id, to).catch(report);
  async function openSaved(path: string, restoring: boolean) {
    await tick();
    await (activeScreen() ?? screens.get(null)?.screen)?.startup(path, restoring);
  }
  const activeNow = () => showingHome ? null : activeId;
  function showHome() {
    if (!canSwitch()) return;
    home = "selected";
    manager.selectHome();
    void tick().then(() => document.querySelector<HTMLButtonElement>('[data-tab-id="home"][aria-current="true"]')?.focus());
  }
  async function closeHome() {
    if (!canSwitch()) return;
    if (showingHome && projects.length && !visibleTabs.some(tab => tab.id === activeId)) {
      const next = visibleTabs[0] ?? tabs[0];
      if (next) await manager.activate(next.id);
      if (showingHome && projects.length && !visibleTabs.length) return;
    }
    home = "closed";
  }
  const closeOtherTabs = (id: RepoSessionId) => manager.closeOthers(id).catch(report);
  const stepTab = (by: 1 | -1) => manager.step(by, showingHome).catch(report);
  const jumpTab = (n: number) => {
    const tab = visibleTabs[n - 1];
    if (tab) activateTab(tab.id);
  };

  async function lostTab(id: RepoSessionId, gone: Gone) {
    const shown = activeId === id;
    await tick();
    await manager.lose(id).catch(report);
    if (shown && activeId === null) screens.get(null)?.screen.showGone(gone);
  }

  let askingToClose = false;
  async function closeRequested(event: CloseRequestedEvent) {
    if (askingToClose || blocked) {
      api.cancelQuit().catch(() => {});
      return event.preventDefault();
    }
    askingToClose = true;
    try {
      const drafts = draftSaves();
      for (const save of drafts) save.retry();
      const [conflicts, reviewWhy] = await Promise.all([
        Promise.all(drafts.map((save) => save.settle(3000))),
        settleReviewSaves(3000),
      ]);
      const conflictWhy = conflicts.find(Boolean);
      const why = conflictWhy ?? reviewWhy;
      const kind = conflictWhy ? "conflict" : "review";
      const warning = closeWarning(kind, why, favoriteDrafts());
      if (!warning) return;
      event.preventDefault();
      const answer = await message(warning, {
        title: why === null ? "Unsaved Favorites" : `Your ${kind} draft isn’t saved`,
        kind: "warning",
        buttons: why === null ? { ok: "Close Without Saving", cancel: "Cancel" }
          : { yes: "Try Again", no: "Close Without Saving", cancel: "Cancel" },
      }).catch(() => "Cancel");
      if (answer === "Close Without Saving") return void getCurrentWindow().destroy();
      if (answer === "Try Again") return void getCurrentWindow().close();
      api.cancelQuit().catch(() => {});
    } finally {
      askingToClose = false;
    }
  }

  onMount(() => {
    let alive = true;
    let restoringLayout = false;
    const window = getCurrentWindow();
    void api.getSetting<boolean>(settings.sidebarHidden).then((hidden) => {
      if (alive && typeof hidden === "boolean") sideHidden = hidden;
    }).catch(() => {});
    void loadDetailsChrome();
    const guards = beforeUpdateRestart(async () => {
      const problem = keepMessagesForRestart();
      if (problem) return problem;
      const drafts = [...screens.values()].filter(({ scope }) => scope.id !== null).map(({ scope }) => scope.draftSaves);
      for (const save of drafts) save.retry();
      const failed = (await Promise.all(drafts.map(save => save.settle(3000)))).find(Boolean);
      return failed ? "Oxbow could not save a conflict draft. Save it before restarting to install the update." : restartProblem(favoriteDrafts());
    });
    const stops = [
      window.onCloseRequested(closeRequested),
      window.listen<ShortcutId>("menu-command", ({ payload }) => {
        if (!blocked && activeId === null) activeScreen()?.fromMenu(payload);
      }),
      window.listen<string>("menu-open", ({ payload }) => { if (!blocked) activeScreen()?.recentFromMenu(payload); }),
      window.onFocusChanged(({ payload }) => { if (payload) activeScreen()?.windowFocused(); }),
      listen<[string, number]>("favorites-changed", ({ payload: [key, revision] }) => {
        for (const { scope } of screens.values()) scope.favorites.changed(key, revision);
      }),
      listen("account-changed", () => { for (const { screen } of screens.values()) screen.accountChanged(); }),
      listen("repo-projects-changed", () => void refreshProjects().catch(report)),
      listen<string>("code-theme-warmup", ({ payload }) => void themeStore.warmup(payload)),
      listen<string>("trust-changed", ({ payload }) => { for (const { screen } of screens.values()) screen.trustChanged(payload); }),
      window.listen<string>("open-file-error", ({ payload }) => { if (activeId === null) report(payload); }),
      listen<string>("worktree-removed", ({ payload }) => {
        rememberCommitForm(payload, false);
        if (main) removeSavedWorktree(payload);
        void manager.removeRestored(payload).catch(report);
      }),
      window.listen<{ generation: number; closing: RepoSessionId[] }>("repo-tabs-prepare", async ({ payload }) => {
        const { generation, closing } = payload;
        if (generation <= finishing || preparing >= generation) return;
        preparing = generation;
        let problem: string | null = null;
        try {
          await manager.settled;
          await tick();
          if (!noDialog()) problem = "Close unfinished dialogs before hiding repository tabs.";
          else problem = (await Promise.all(closing.map(tabDraftProblem))).find(Boolean) ?? null;
          if (!problem && alive && preparing === generation && !await beforeCloseBatch(closing)) {
            problem = "Keep the tabs open to save your Favorites drafts.";
          }
        } catch (error) {
          problem = String(error);
        }
        if (alive && preparing === generation) await api.repoTabsReady(generation, problem).catch(report);
      }),
      listen<{ generation: number; enabled: boolean; closed: RepoSessionId[] }>("repo-tabs-finished", ({ payload }) => {
        if (payload.generation <= finishing) {
          if (payload.closed.length) void manager.setMode(tabsEnabled, payload.closed).catch(report);
          return;
        }
        finishing = payload.generation;
        if (preparing && preparing <= finishing) preparing = 0;
        const enabling = payload.enabled && !tabsEnabled;
        tabsEnabled = payload.enabled;
        if (!tabsEnabled) home = "closed";
        void manager.setMode(tabsEnabled, payload.closed).then(() => {
          if (enabling && tabsEnabled && main && launched) saveTabLayout(tabs, manager.layoutActive, undefined, manager.projects);
        }).catch(report);
      }),
    ];
    eventsReady = api.repoEvents((notice) => { void manager.receive(notice)?.catch(report); });
    void Promise.all([eventsReady, ...stops]).then(async () => {
      const previous = finishing;
      const [enabled, { path, restoreTabs, explicit }] = await Promise.all([api.repoTabsEnabled(), api.initialRepo()]);
      if (!alive) return;
      if (previous === finishing) {
        tabsEnabled = enabled;
        await manager.setMode(enabled, [], main && !enabled ? readTabLayout() : null);
      }
      if (!alive) return;
      void refreshProjects().catch(report);
      const layout = restoreTabs ? readTabLayout() : null;
      if (layout && tabsEnabled) {
        const restored = await reclaimProjects(layout);
        restoringLayout = true;
        await manager.restore(restored, (folder) => openSaved(folder, true), explicit ? path : null);
      } else {
        const folder = path ?? layout?.active ?? layout?.paths.at(-1);
        if (folder) await openRepository(folder);
      }
    }).catch((error) => { if (alive) report(error); }).finally(() => {
      if (!alive) return;
      if (main && tabsEnabled && (tabs.length || restoringLayout)) saveTabLayout(tabs, manager.layoutActive, undefined, manager.projects);
      launched = true;
    });
    return () => {
      alive = false;
      manager.dispose();
      guards();
      for (const stop of stops) void stop.then((unlisten) => unlisten(), () => {});
    };
  });
</script>

<svelte:window onkeydown={onTabModifier} onkeyup={onTabModifier} onblur={() => setNumberPhase("idle")} />

<span class="sr-only" role="status">{updates.actionLabel ? updates.notice.title : ""}</span>
<span class="sr-only" role="status">{openingTab ? `Opening ${openingTab.repo.name}…` : ""}</span>

{#snippet tabStrip(openMenu: ((event: MouseEvent, extra: MenuEntry[]) => void) | undefined, openRecent: (pick?: (path: string) => void) => void, copyPath: (path: string) => void, update: Snippet | undefined)}
  {#if tabs.length > 0 || home !== "closed" || savedProjects.length}
    <RepoTabStrip {tabs} {projects} {savedProjects} {projectActions}
      tabHead={id => screens.get(id)?.screen.tabHead()}
      {activeId} openingId={openingTab?.id} showNumbers={numberPhase === "showing"} {openMenu} {openRecent} {copyPath}
      openInFileManager={openTabInFileManager} {update}
      openInEditor={folderEditorName === null && !prefs.get("oxbow.openIn.editor") ? undefined : (id) => void apiForSession(id).openRepositoryInEditor().catch(report)}
      openInTerminal={(id) => void apiForSession(id).openInTerminal().catch(report)}
      home={home !== "closed"} homeSelected={showingHome} {showHome} {closeHome}
      activate={activateTab} close={closeTab} closeOthers={closeOtherTabs}
      canSwitch={canSwitch} activeNow={activeNow} move={moveTab}
      saveTag={(path, id) => void prefs.saveRepositoryTabTag(path, id).catch(report)}
      customizeTags={() => void api.openSettings(REPOSITORY_TAB_TAGS_GROUP).catch(report)} />
  {/if}
{/snippet}

<RepoTabView {register} tab={null} active={showingHome || activeId === null} homePanel={home !== "closed"} {blocked} {folderEditorName} bind:sideHidden
  {launched} tabStrip={tabsEnabled && launched && (showingHome || (activeId === null && (tabs.length > 0 || home !== "closed" || savedProjects.length))) ? tabStrip : undefined}
  stepRepoTab={tabsEnabled && (showingHome ? visibleTabs.length > 0 : visibleTabs.length > 1) ? stepTab : undefined}
  jumpRepoTab={showingHome && visibleTabs.length > 1 ? jumpTab : undefined}
  {openPath} />
{#each tabs as tab (tab.id)}
  {#if !isPending(tab)}
    <RepoTabView {register} {tab} cold={!recentViews.includes(tab.id)} active={!showingHome && activeId === tab.id} {blocked} {launched} {folderEditorName} bind:sideHidden
      tabStrip={tabsEnabled && !showingHome && activeId === tab.id ? tabStrip : undefined}
      showHome={tabsEnabled ? showHome : undefined}
      stepRepoTab={tabsEnabled && visibleTabs.length > 1 ? stepTab : undefined}
      jumpRepoTab={tabsEnabled && visibleTabs.length > 1 ? jumpTab : undefined}
      openPath={(path, from) => openPath(path, {
        ...from, live: () => from.live() && tabs.some(open => open.id === tab.id),
      })} closeTab={() => closeTab(tab.id)} lostTab={(gone) => lostTab(tab.id, gone)} />
  {/if}
{/each}

<style>
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
