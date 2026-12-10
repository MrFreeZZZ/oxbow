<script module lang="ts">
  import type { RepoProject } from "./api";
  import type { OpenRepoProject } from "./repoProjects";

  export interface ProjectTabActions {
    create(path: string): Promise<string | undefined>;
    edit(id: string, fields: Partial<Pick<RepoProject, "name" | "color">>): void;
    toggle(id: string): void;
    moveTab(path: string, project: string | null, before: string | null): Promise<void>;
    move(id: string, before: string | null): Promise<void>;
    remove(path: string): void;
    openRepository(id: string, path: string): void;
    reopen(project: RepoProject): void;
    ungroup(id: string): void;
    close(id: string): void;
    delete(project: RepoProject): void;
  }
</script>

<script lang="ts">
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import type { RepoSessionId } from "./api";
  import { withKeys } from "./keys";
  import { prefs } from "./prefs.svelte";
  import { REPOSITORY_TAB_TAGS, type RepositoryTabTagId } from "./repositoryTabTags";
  import { tabDragOffsets } from "./repoTabDrag";
  import { beginTabDrag, noteTabOrder, tabGesture } from "./repoTabDrag.svelte";
  import { projectForPath, projectTextColor } from "./repoProjects";
  import { isPending, repoTabActions, type ShownTab } from "./repoTabs";
  import { combo, mac } from "./shortcuts";
  import { keyFocus } from "./tabs";
  import { tick, type Snippet } from "svelte";

  let { tabs, projects, savedProjects, projectActions, activeId, openingId, showNumbers, openMenu, openRecent, copyPath, openInFileManager, activate, close, closeOthers, canSwitch, activeNow, move, saveTag, customizeTags,
    home, homeSelected, showHome, closeHome, update }: {
    tabs: readonly ShownTab[];
    projects: readonly OpenRepoProject[];
    projectActions: ProjectTabActions;
    savedProjects: readonly RepoProject[];
    activeId: RepoSessionId | null;
    openingId?: RepoSessionId;
    /** 1–9 in place of the folder icon, while ⌘ or Ctrl is held. */
    showNumbers: boolean;
    openMenu?: (event: MouseEvent, extra: MenuEntry[]) => void;
    openRecent: (pick?: (path: string) => void) => void;
    copyPath: (path: string) => void;
    openInFileManager: (tab: ShownTab) => void;
    activate: (id: RepoSessionId) => Promise<void>;
    close: (id: RepoSessionId) => Promise<void>;
    closeOthers: (id: RepoSessionId) => Promise<void>;
    canSwitch: () => boolean;
    /** The window's active tab, read after this strip has been remounted. */
    activeNow: () => RepoSessionId | null;
    move: (id: RepoSessionId, to: number) => Promise<void>;
    saveTag: (path: string, id: RepositoryTabTagId | null) => void;
    customizeTags: () => void;
    home: boolean;
    homeSelected: boolean;
    showHome: () => void;
    closeHome: () => Promise<void>;
    update?: Snippet;
  } = $props();

  let list = $state<HTMLDivElement>();
  let projectOutlineRect = $state<DOMRectReadOnly>();
  const projectOutline = $derived.by(() => {
    const width = projectOutlineRect?.width;
    if (!width) return null;
    // One stroke keeps the sides and feet aligned at fractional display scales.
    return `M0 33 H5 C10 33 13 26 13 22 V10 A9 9 0 0 1 22 1 H${width - 22}
      A9 9 0 0 1 ${width - 13} 10 V22 C${width - 13} 26 ${width - 10} 33 ${width - 5} 33 H${width}`;
  });
  let focused = $state<RepoSessionId | string | null>(null);
  type Context = { x: number; y: number; anchor: HTMLButtonElement } &
    ({ tab: ShownTab } | { project: string } | { catalog: true });
  let menu = $state<Context | null>(null);
  const projectEntries: MenuEntry[] = $derived(savedProjects.length ? [{
    kind: "sub", label: "Projects", icon: menuIcons.folder, menu: () => savedProjects.map(project => ({
      kind: "sub", id: project.id, label: project.name || "Unnamed Project",
      menu: () => catalogEntries(project),
    })),
  }] : []);

  const activeSelector = '[data-repo-tab-list] [data-tab-id][aria-current="true"]';
  const entries = $derived.by(() => {
    const result: ({ key: number; tab: ShownTab; project?: OpenRepoProject } | { key: string; header: OpenRepoProject })[] = [];
    const added = new Set<string>();
    for (const tab of tabs) {
      const project = projectForPath(projects, tab.repo.canonicalPath);
      if (project && !added.has(project.id)) {
        added.add(project.id);
        result.push({ key: `p:${project.id}`, header: project });
      }
      if (!project?.collapsed) result.push({ key: tab.id, tab, project });
    }
    return result;
  });
  const shownTabs = $derived(entries.flatMap(entry => "tab" in entry ? [entry.tab] : []));
  const entryIds = $derived(entries.map(entry => entry.key));
  const orderKey = $derived(entryIds.join("\0"));
  const currentId = $derived(homeSelected ? "home" : activeId);
  const focusId = $derived([focused, currentId, openingId].find(id =>
    id === "home" ? home : id != null && entryIds.includes(id)) ?? entryIds[0] ?? (home ? "home" : undefined));
  const offsets = $derived.by(() => {
    const gesture = tabGesture.current;
    if (!gesture?.dragging || gesture.projectSlots || gesture.originKey !== orderKey || gesture.slots.length !== entries.length) return null;
    return tabDragOffsets(gesture.slots, gesture.from, gesture.to, gesture.left, gesture.overlap);
  });
  const groupDrag = $derived.by(() => {
    const gesture = tabGesture.current;
    return gesture?.dragging && gesture.projectSlots && gesture.originKey === orderKey ? gesture : null;
  });
  const settling = $derived.by(() => {
    const gesture = tabGesture.current;
    return !!gesture?.settling && gesture.originKey === orderKey;
  });

  $effect(() => noteTabOrder(orderKey));

  $effect(() => {
    if (tabGesture.current?.dragging) return;
    const node = list;
    const tab = node?.querySelector(`[data-tab-id="${openingId ?? currentId}"]`);
    if (!node || !tab) return;
    const reveal = () => tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(node);
    return () => resize.disconnect();
  });

  // The strip is created again in the newly active repository; keep the scroll the drag measured.
  $effect(() => {
    const node = list;
    const gesture = tabGesture.current;
    if (!node || !gesture?.dragging || gesture.originKey !== orderKey) return;
    if (Math.abs(node.scrollLeft - gesture.scroll) > 1) node.scrollLeft = gesture.scroll;
  });

  async function withTabFocus(action: Promise<void>) {
    await action;
    await tick();
    if (!document.hasFocus()) return;
    const tab = document.querySelector<HTMLButtonElement>(activeSelector);
    if (tab && (document.activeElement === document.body || list?.contains(document.activeElement))) keyFocus(tab);
  }

  function showContext(event: MouseEvent | KeyboardEvent, tab: ShownTab) {
    event.preventDefault();
    const anchor = event.currentTarget as HTMLButtonElement;
    const box = anchor.getBoundingClientRect();
    menu = event instanceof MouseEvent && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY, tab, anchor }
      : { x: box.left, y: box.bottom + 4, tab, anchor };
  }

  function showProjectContext(anchor: HTMLButtonElement, project: string) {
    const box = anchor.getBoundingClientRect();
    menu = { x: box.left, y: box.bottom + 4, project, anchor };
  }

  function showRepositoryMenu(event: MouseEvent) {
    if (openMenu) {
      openMenu(event, projectEntries);
      return;
    }
    const anchor = event.currentTarget as HTMLButtonElement;
    const box = anchor.getBoundingClientRect();
    menu = { x: box.left, y: box.bottom + 4, catalog: true, anchor };
  }

  function hideContext() {
    const anchor = menu?.anchor;
    menu = null;
    if (document.hasFocus() && document.activeElement?.closest('[role="menu"]')) anchor?.focus();
  }

  function contextEntries(tab: ShownTab): MenuEntry[] {
    const actions = repoTabActions(tab, tabs.length, {
      copyPath,
      openInFileManager,
      saveTag,
      close: (id) => void withTabFocus(close(id)),
      closeOthers: (id) => void withTabFocus(closeOthers(id)),
    });
    const selected = prefs.repositoryTabTag(tab.repo.canonicalPath);
    const path = tab.repo.canonicalPath;
    const project = projectForPath(projects, path);
    return [
      { kind: "item", icon: menuIcons.copy, ...actions.copy },
      { kind: "item", icon: menuIcons.reveal, ...actions.openInFileManager },
      { kind: "sep" },
      { kind: "swatches", label: "Repository Tab Tag", choices: [
        { label: "No Tag", icon: menuIcons.tag, checked: selected === null, run: () => actions.tag(null) },
        ...REPOSITORY_TAB_TAGS.map(({ id }) => ({
          ...prefs.repositoryTabTagStyle(id), checked: selected === id, run: () => actions.tag(id),
        })),
      ] },
      { kind: "item", label: "Customize Folder Tags…", icon: menuIcons.tag, run: customizeTags },
      { kind: "sep" },
      { kind: "sub", label: "Add Tab to Project", icon: menuIcons.folder, entries: [
        { label: "New Project", run: () => void createAndEdit(path) },
        ...projects.filter(item => item !== project).map(item => ({
          id: item.id, label: item.name || "Unnamed Project", run: () => void projectActions.moveTab(path, item.id, null),
        })),
      ] },
      ...(project ? [{ kind: "item" as const, label: "Remove from Project", icon: menuIcons.bad,
        run: () => projectActions.remove(path) }] : []),
      { kind: "sep" },
      { kind: "item", icon: menuIcons.bad, ...actions.close },
      { kind: "item", icon: menuIcons.bad, ...actions.others },
    ];
  }

  async function createAndEdit(path: string) {
    const id = await projectActions.create(path);
    if (!id) return;
    await tick();
    const anchor = list?.querySelector<HTMLButtonElement>(`[data-strip-item="p:${id}"] button`);
    if (anchor) showProjectContext(anchor, id);
  }

  function catalogEntries(project: RepoProject): MenuEntry[] {
    const open = projects.find(item => item.id === project.id);
    return open ? projectContextEntries(open) : [
      { kind: "item", label: "Open Project", icon: menuIcons.open, run: () => projectActions.reopen(project) },
      deleteProjectEntry(project),
    ];
  }

  function projectContextEntries(project: OpenRepoProject): MenuEntry[] {
    return [
      { kind: "field", label: "Project name", value: project.name,
        change: name => projectActions.edit(project.id, { name }) },
      { kind: "swatches", label: "Project color", keepOpen: true, choices: REPOSITORY_TAB_TAGS.map(({ id }) => ({
        ...prefs.repositoryTabTagStyle(id), checked: id === project.color, run: () => projectActions.edit(project.id, { color: id }),
      })) },
      { kind: "sep" },
      { kind: "item", label: "Open Repository in Project…", icon: menuIcons.open,
        run: () => openRecent(path => projectActions.openRepository(project.id, path)) },
      { kind: "item", label: "Ungroup Tabs", icon: menuIcons.folder, run: () => projectActions.ungroup(project.id) },
      { kind: "item", label: "Close Project", icon: menuIcons.bad, run: () => projectActions.close(project.id) },
      deleteProjectEntry(project),
    ];
  }

  function deleteProjectEntry(project: RepoProject): MenuEntry {
    return { kind: "item", label: "Delete Project…", icon: menuIcons.drop, danger: true, run: () => projectActions.delete(project) };
  }

  function tabKey(event: KeyboardEvent, tab?: ShownTab, project?: OpenRepoProject) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (tab) showContext(event, tab);
      else if (project) {
        event.preventDefault();
        showProjectContext(event.currentTarget as HTMLButtonElement, project.id);
      }
      return;
    }
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const buttons = Array.from(list?.querySelectorAll<HTMLButtonElement>('[data-tab-id], [data-project-button]') ?? []);
    const at = buttons.indexOf(event.currentTarget as HTMLButtonElement);
    const last = buttons.length - 1;
    const next = event.key === "ArrowLeft" ? (at + last) % buttons.length :
      event.key === "ArrowRight" ? (at + 1) % buttons.length :
      event.key === "Home" ? 0 : event.key === "End" ? last : -1;
    if (next < 0) return;
    event.preventDefault();
    const button = buttons[next];
    if (button) keyFocus(button);
  }

  function dragOffset(key: number | string, index: number, project?: OpenRepoProject) {
    if (offsets) return offsets[index];
    if (!groupDrag) return undefined;
    if (key !== groupDrag.id && (!project || groupDrag.id !== `p:${project.id}`)) return undefined;
    return groupDrag.left - groupDrag.slots[groupDrag.from].left;
  }
</script>

<div class="strip" data-tauri-drag-region>
  {#if openMenu || projectEntries.length}
    <button class="control repository" onclick={showRepositoryMenu} aria-label="Repository menu" aria-haspopup="menu" title="Repository menu">
      <svg class="icon" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" /></svg>
    </button>
  {/if}
  <div class="list" data-repo-tab-list role="toolbar" aria-label="Repository tabs" bind:this={list}
    class:reordering={!!offsets} class:settling class:grouped={projects.length > 0}
    onfocusout={(event) => { if (!list?.contains(event.relatedTarget as Node | null)) focused = null; }}>
    {#each entries as entry, index (entry.key)}
      {@const offset = dragOffset(entry.key, index, "tab" in entry ? entry.project : entry.header)}
      {#if "header" in entry}
        {@const project = entry.header}
        {@const color = prefs.repositoryTabTagStyle(project.color).color}
        <div class="project" class:project-dragging={offset !== undefined} role="presentation"
          class:drop-into={groupDrag?.destination?.project === project.id && groupDrag.destination.before === null}
          data-strip-item={entry.key} data-strip-path={project.paths[0]} data-strip-project={project.id} data-strip-label
          style:--project-color={color}
          style:transform={offset === undefined ? undefined : `translateX(${Math.round(offset)}px)`}>
          <button class="project-button" class:unnamed={!project.name} data-project-button type="button"
            aria-label={project.name ? `${project.name} project` : "Unnamed project"} aria-expanded={!project.collapsed}
            title={project.name || "Unnamed project"} tabindex={focusId === entry.key ? 0 : -1}
            style:--project-text={projectTextColor(color)}
            onclick={() => projectActions.toggle(project.id)} onfocus={() => focused = entry.key}
            onkeydown={event => tabKey(event, undefined, project)}
            oncontextmenu={event => { event.preventDefault(); showProjectContext(event.currentTarget, project.id); }}
            onpointerdown={event => beginTabDrag(event, entry.key, entryIds, {
              canSwitch, activate: async () => {}, isCurrent: () => true, move: async () => {},
              moveProject: target => projectActions.move(project.id, target.before),
            })}>
            {#if project.name}<span>{project.name}</span>{/if}
          </button>
        </div>
      {:else}
      {@const { tab, project } = entry}
      {@const selected = tab.id === currentId}
      {@const opening = tab.id === openingId}
      {@const tag = prefs.repositoryTabTag(tab.repo.canonicalPath)}
      {@const number = shownTabs.indexOf(tab)}
      <div class="item" class:selected class:dragging={!!offsets && tab.id === tabGesture.current?.id} role="presentation"
        class:project-dragging={!!groupDrag && offset !== undefined}
        class:group-end={project && project.paths.at(-1) === tab.repo.canonicalPath}
        data-strip-item={tab.id} data-strip-path={tab.repo.canonicalPath} data-strip-project={project?.id}
        style:--project-color={project ? prefs.repositoryTabTagStyle(project.color).color : undefined}
        style:transform={offset === undefined ? undefined : `translateX(${Math.round(offset)}px)`}>
        {#if project && selected && !offsets}
          <svg class="project-outline" aria-hidden="true" bind:contentRect={projectOutlineRect}>
            {#if projectOutline}
              <path d={`${projectOutline} V34 H0Z`} fill="var(--active-tab-fill)" />
              <path d={projectOutline} fill="none" stroke="var(--project-color)" stroke-width="var(--project-stroke)" />
            {/if}
          </svg>
        {/if}
        <button class="tab-button" aria-current={selected} aria-busy={opening || undefined}
          aria-controls={isPending(tab) ? undefined : `repo-panel-${tab.id}`}
          aria-keyshortcuts={shownTabs.length > 1 && number < 9 ? `${mac ? "Meta" : "Control"}+${number + 1}` : undefined}
          tabindex={tab.id === focusId ? 0 : -1} data-tab-id={tab.id} title={tab.repo.path}
          onpointerdown={(event) => beginTabDrag(event, tab.id, entryIds, {
            canSwitch,
            activate: () => activate(tab.id),
            isCurrent: () => activeNow() === tab.id,
            move: (to) => move(tab.id, to),
            moveProject: projects.length ? target => projectActions.moveTab(tab.repo.canonicalPath, target.project, target.before) : undefined,
          })}
          onclick={(event) => {
            const picking = activate(tab.id);
            if (event.detail === 0) void withTabFocus(picking);
          }}
          onfocus={() => focused = tab.id} onkeydown={(event) => tabKey(event, tab)}
          oncontextmenu={(event) => showContext(event, tab)}>
          {#if opening}
            <span class="spinner" aria-hidden="true"></span>
          {:else if showNumbers && number < 9}
            <span class="number" aria-hidden="true">{number + 1}</span>
          {:else}
            <svg class="icon folder" viewBox="0 0 16 16" style:--tag-color={tag ? prefs.repositoryTabTagStyle(tag).color : undefined}><path d={menuIcons.folder} /></svg>
          {/if}
          <span>{tab.repo.name}</span>
        </button>
        <button class="control close" tabindex={selected ? 0 : -1} aria-label={`Close ${tab.repo.name} tab`}
          title={`Close ${tab.repo.name} tab`} oncontextmenu={(event) => showContext(event, tab)}
          onclick={(event) => {
            const closing = close(tab.id);
            if (event.detail === 0) void withTabFocus(closing);
          }}>
          <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.bad} /></svg>
        </button>
        {#if project}
          <span class="project-line" aria-hidden="true"></span>
        {/if}
        {#if groupDrag?.destination?.before === tab.repo.canonicalPath}
          <span class="drop-marker" aria-hidden="true"></span>
        {/if}
      </div>
      {/if}
    {/each}
    {#if home}
      <div class="item home" class:selected={homeSelected} role="presentation">
        <button class="tab-button" aria-current={homeSelected} aria-controls="repo-panel-home"
          tabindex={focusId === "home" ? 0 : -1} data-tab-id="home" title="Oxbow Home"
          onclick={showHome} onfocus={() => focused = "home"} onkeydown={tabKey}>
          <svg class="icon folder" viewBox="0 0 16 16"><path d={menuIcons.home} /></svg>
          <span>Oxbow Home</span>
        </button>
        <button class="control close" tabindex={homeSelected ? 0 : -1} aria-label="Close Oxbow Home tab"
          title="Close Oxbow Home tab" onclick={() => void withTabFocus(closeHome())}>
          <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.bad} /></svg>
        </button>
      </div>
    {/if}
  </div>
  <button class="control add" onclick={() => openRecent()} aria-label="Open recent repository" aria-haspopup="dialog"
    title={withKeys("Open Recent…", combo("openRecent"))}>
    <svg class="icon" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" /></svg>
  </button>
  {#if update}
    <div class="update">{@render update()}</div>
  {/if}
</div>
{#if menu}
  {#if "tab" in menu}
    <Menu x={menu.x} y={menu.y} label={menu.tab.repo.name} entries={contextEntries(menu.tab)} onClose={hideContext} />
  {:else if "project" in menu}
    {@const id = menu.project}
    {@const project = projects.find(item => item.id === id)}
    {#if project}
      <Menu x={menu.x} y={menu.y} label={project.name || "Unnamed project"} entries={projectContextEntries(project)} onClose={hideContext} />
    {/if}
  {:else}
    <Menu x={menu.x} y={menu.y} label="Repository menu" entries={projectEntries} onClose={hideContext} />
  {/if}
{/if}

<style>
  /* Chrome shows 6 px of track above the 34 px visible tab. */
  .strip {
    --track: var(--theme-tab-strip, var(--theme-sidebar, color-mix(in srgb, var(--accent) 15%, var(--win))));
    --active-tab-fill: var(--theme-tab-active, var(--surface-toolbar));
    --active-tab-edge: var(--theme-tab-active-border, var(--accent));
    --tab-box: 256px;
    --tab-overlap: 18px;
    --tab-top: 10px;
    --tab-foot: 12px;
    --tab-bottom-inset: 6px;
    --project-stroke: 2px;
    height: var(--repo-tabs-height);
    display: flex;
    align-items: flex-end;
    gap: var(--space-1);
    padding-inline: var(--repo-tabs-leading) var(--space-2);
    background: var(--track);
    box-shadow: inset 0 -1px var(--theme-tab-strip-border, var(--sep));
    font-size: var(--text-small);
  }
  .list {
    display: flex;
    flex: 0 1 auto;
    width: max-content;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .update {
    display: flex;
    align-self: center;
    margin-inline-start: auto;
  }
  .item {
    position: relative;
    z-index: 0;
    flex: 1 1 var(--tab-box);
    width: var(--tab-box);
    max-width: var(--tab-box);
    min-width: 76px;
    height: 34px;
    display: flex;
    align-items: center;
    gap: var(--space-1);
    margin-right: calc(var(--tab-overlap) * -1);
    padding: 0;
    overflow: hidden;
  }
  .item:last-child { margin-right: 0; }
  .item:has(+ .project) { margin-right: 0; }
  .project {
    position: relative;
    height: 34px;
    flex: 0 0 auto;
    margin-inline: 3px 5px;
  }
  .project:last-child { margin-inline-end: 0; }
  .project-button {
    display: grid;
    place-items: center;
    height: 20px;
    min-width: 20px;
    max-width: calc((var(--tab-box) - var(--tab-overlap)) / 2 + 12px);
    margin-top: 4px;
    padding: 0 6px;
    border: 0;
    border-radius: var(--radius-s);
    background: var(--project-color);
    color: var(--project-text);
    font: inherit;
    line-height: 16px;
  }
  .project-button:hover { background-image: linear-gradient(var(--hover-wash), var(--hover-wash)); }
  .project-button:focus-visible { box-shadow: var(--focus-ring); }
  .drop-into .project-button { outline: 2px solid var(--project-color); outline-offset: 2px; }
  .project-button span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; max-width: 100%; }
  .project-button.unnamed { border-radius: var(--radius-pill); }
  .project:has(.project-button[aria-expanded="true"])::after,
  .project-line {
    position: absolute;
    z-index: 1;
    inset: auto 0 0;
    height: var(--project-stroke);
    background: var(--project-color);
    pointer-events: none;
  }
  .project:has(.project-button[aria-expanded="true"])::after {
    content: "";
    inset-inline: 2px -5px;
    border-start-start-radius: 1px;
    border-end-start-radius: 1px;
  }
  .group-end:has(+ .item) .project-line { right: var(--tab-overlap); }
  .item.selected:not(.dragging) .project-line { display: none; }
  .item.dragging .project-line {
    inset-inline-end: 0;
    mask-image: linear-gradient(to right, #000 6px, transparent 6px calc(100% - 6px), #000 calc(100% - 6px));
  }
  .project.project-dragging, .item.project-dragging { z-index: 4; }
  .drop-marker {
    position: absolute;
    z-index: 3;
    inset: 2px auto 6px 5px;
    width: 2px;
    border-radius: var(--radius-pill);
    background: var(--accent);
    pointer-events: none;
  }
  .item:hover { z-index: 1; }
  .item.selected { z-index: 2; }
  .grouped .item { min-width: calc(var(--tab-box) / 2); }
  .list.reordering .item {
    transition: transform 200ms ease;
  }
  .list.reordering:not(.settling) .item.dragging {
    z-index: 3;
    transition: none;
  }
  .list.reordering .item.dragging {
    z-index: 3;
    overflow: visible;
  }
  .list.reordering .item:not(.dragging) {
    pointer-events: none;
  }
  .list.reordering .item.dragging::before {
    inset: 1px 0;
    border-radius: var(--tab-top);
    background: var(--active-tab-fill);
    box-shadow: var(--glass-shadow);
  }
  .list.reordering .item.dragging::after,
  .list.reordering .item:not(.dragging)::after {
    opacity: 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .list.reordering .item { transition: none; }
  }
  .item:not(.selected):not(:hover):not(:has(+ .item:hover)):not(:has(+ .selected))::after {
    content: "";
    position: absolute;
    top: 6px;
    right: 8px;
    height: 16px;
    width: 2px;
    border-radius: 1px;
    background: var(--theme-tab-divider, color-mix(in srgb, var(--text2) 26%, transparent));
    pointer-events: none;
  }
  .item.selected::before {
    content: "";
    position: absolute;
    inset: 0 var(--tab-foot);
    border-radius: var(--tab-top) var(--tab-top) 0 0;
    background: var(--active-tab-fill);
    box-shadow: inset 0 2px var(--active-tab-edge);
    pointer-events: none;
  }
  .item.selected::after {
    content: "";
    position: absolute;
    inset: auto 0 0;
    height: var(--tab-foot);
    background:
      radial-gradient(circle at 0 0, transparent calc(var(--tab-foot) - .5px), var(--active-tab-fill) var(--tab-foot)) left / var(--tab-foot) 100% no-repeat,
      radial-gradient(circle at 100% 0, transparent calc(var(--tab-foot) - .5px), var(--active-tab-fill) var(--tab-foot)) right / var(--tab-foot) 100% no-repeat;
    pointer-events: none;
  }
  .item.dragging[data-strip-project]::before {
    border: var(--project-stroke) solid var(--project-color);
    border-bottom: 0;
  }
  .item.selected[data-strip-project]:not(.dragging)::before,
  .item.selected[data-strip-project]:not(.dragging)::after { content: none; }
  .project-outline {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .item:not(.selected)::before {
    content: "";
    position: absolute;
    inset: 0 var(--tab-foot) var(--tab-bottom-inset);
    border-radius: var(--radius-m);
    background-color: var(--theme-tab-inactive, transparent);
    pointer-events: none;
  }
  .item:not(.selected):hover::before {
    background-image: linear-gradient(var(--hover-wash), var(--hover-wash));
  }
  .item:not(.selected):has(.tab-button:active)::before {
    background-image: linear-gradient(var(--press-wash), var(--press-wash));
  }
  .item:not(.selected):has(.tab-button:is(:focus-visible, :global(.key-focus)))::before {
    box-shadow: var(--focus-ring);
  }
  .tab-button,
  .control {
    position: relative;
    display: flex;
    align-items: center;
    border: 0;
    border-radius: var(--radius-s);
    background-color: transparent;
    color: var(--text2);
    font: inherit;
  }
  .control:hover {
    background-image: linear-gradient(var(--hover-wash), var(--hover-wash));
  }
  .control:active {
    background-image: linear-gradient(var(--press-wash), var(--press-wash));
  }
  .tab-button {
    align-self: stretch;
    flex: 1;
    min-width: 0;
    gap: 6px;
    padding: 0 0 var(--tab-bottom-inset) 20px;
    color: var(--theme-tab-fg, var(--text));
    text-align: left;
    font-weight: 400;
  }
  .tab-button:is(:focus-visible, :global(.key-focus)) {
    outline-style: none;
  }
  .selected .tab-button:is(:focus-visible, :global(.key-focus)) span {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .tab-button span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .folder {
    flex: 0 0 16px;
    color: var(--tag-color, var(--text2));
    fill: var(--tag-color, none);
  }
  .spinner {
    flex: 0 0 12px;
    height: 12px;
    margin-inline: 2px;
    border-radius: 50%;
    border: 1.5px solid color-mix(in srgb, var(--text2) 30%, transparent);
    border-top-color: var(--accent);
    border-right-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  /* The close button's gray circle, holding the shortcut digit. */
  .number {
    flex: 0 0 16px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    border-radius: var(--radius-pill);
    background: var(--hover-wash);
    color: var(--text);
    font-size: var(--text-small);
    font-weight: 600;
    line-height: 1;
  }
  .selected .folder { color: var(--tag-color, var(--accent)); }
  .selected .tab-button { color: var(--theme-tab-active-fg, var(--text)); }
  .control {
    flex: none;
    align-self: center;
    justify-content: center;
    padding: 0;
    width: 28px;
    height: 28px;
  }
  .repository {
    background-color: color-mix(in srgb, var(--accent) 11%, var(--track));
    color: var(--text);
    border-radius: var(--radius-m);
  }
  .repository .icon { stroke-width: 2; }
  .close {
    width: 16px;
    height: 16px;
    margin: 0 20px var(--tab-bottom-inset) 0;
    border-radius: var(--radius-s);
  }
  .close .icon { width: 14px; height: 14px; }
  .selected .close, .add { color: var(--text); }
  .add { margin-inline-start: calc(-1 * var(--space-1)); }
</style>
