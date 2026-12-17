<script module lang="ts">
  import type { RepoProject } from "./api";
  import type { OpenRepoProject } from "./repoProjects";

  export interface ProjectTabActions {
    create(path: string): Promise<string | undefined>;
    edit(id: string, fields: Partial<Pick<RepoProject, "name" | "color">>): void;
    toggle(id: string): Promise<void>;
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
  import { menuPaths } from "./icons";
  import LucideIcon from "./LucideIcon.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import type { RepoSessionId } from "./api";
  import { withKeys } from "./keys";
  import { prefs } from "./prefs.svelte";
  import { REPOSITORY_TAB_TAGS, type RepositoryTabTagId } from "./repositoryTabTags";
  import { tabDragOffsets } from "./repoTabDrag";
  import { beginTabDrag, noteTabOrder, tabGesture } from "./repoTabDrag.svelte";
  import { projectForPath } from "./repoProjects";
  import { isPending, repoTabActions, type ShownTab } from "./repoTabs";
  import { combo, mac } from "./shortcuts";
  import { keyFocus } from "./tabs";
  import { tooltip } from "./tooltip";
  import type { HeadInfo } from "./types";
  import { tick, type Snippet } from "svelte";

  let { tabs, tabHead, projects, savedProjects, projectActions, activeId, openingId, showNumbers, openMenu, openRecent, copyPath, openInFileManager, openInEditor, openInTerminal, activate, close, closeOthers, canSwitch, activeNow, move, saveTag, customizeTags,
    home, homeSelected, showHome, closeHome, update }: {
    tabs: readonly ShownTab[];
    tabHead: (id: RepoSessionId) => HeadInfo | undefined;
    projects: readonly OpenRepoProject[];
    projectActions: ProjectTabActions;
    savedProjects: readonly RepoProject[];
    activeId: RepoSessionId | null;
    openingId?: RepoSessionId;
    /** Show the number instead of the folder on tabs too narrow for shortcut hints. */
    showNumbers: boolean;
    openMenu?: (event: MouseEvent, extra: MenuEntry[]) => void;
    openRecent: (pick?: (path: string) => void) => void;
    copyPath: (path: string) => void;
    openInFileManager: (tab: ShownTab) => void;
    openInEditor?: (id: RepoSessionId) => void;
    openInTerminal: (id: RepoSessionId) => void;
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

  const showHints = $derived(showNumbers || prefs.get("oxbow.windows.tabShortcutHints") === "compact");

  function describe(tab: ShownTab) {
    // Restored tabs do not start a Git session until activated.
    const head = isPending(tab) ? undefined : tabHead(tab.id);
    const ref = head?.branch || (head?.commit ? `HEAD at ${head.commit.slice(0, 7)}` : "");
    return (ref ? `${tab.repo.name}  ·  ${ref}` : tab.repo.name) + "\n" + tab.repo.path;
  }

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
  const activeTab = $derived(typeof currentId === "number" ? tabs.find(tab => tab.id === currentId) : undefined);
  const activeProjectId = $derived(activeTab ? projectForPath(projects, activeTab.repo.canonicalPath)?.id : undefined);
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

  // The manager owns the actual toggle and can switch screens on collapse. Animate
  // before that switch, or after the manager has inserted the expanded members.
  const motions = new Map<string, { opening: boolean; animations: Animation[] }>();
  async function toggleGroup(project: OpenRepoProject, button: HTMLButtonElement) {
    const node = list;
    const running = motions.get(project.id);
    if (running) {
      motions.delete(project.id);
      running.animations.forEach(animation => animation.cancel());
      if (!running.opening) return;
    }
    if (!node || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      await projectActions.toggle(project.id);
      return;
    }
    const opening = project.collapsed;
    if (opening) await projectActions.toggle(project.id);
    if (!button.isConnected) return;
    const members = [...node.querySelectorAll<HTMLElement>(".item[data-strip-project]")]
      .filter(item => item.dataset.stripProject === project.id);
    const frames = members.map(item => {
      const width = item.getBoundingClientRect().width + "px";
      return [
        { flexBasis: "0px", minWidth: "0px", maxWidth: "0px", marginRight: "0px", opacity: 0 },
        { flexBasis: width, minWidth: width, maxWidth: width, marginRight: getComputedStyle(item).marginRight, opacity: 1 },
      ];
    });
    // Let the counter take the space the tabs release, even for multi-digit counts.
    const counter = button.querySelector<HTMLElement>(".counter")!;
    const width = counter.scrollWidth + "px";
    const timing = { duration: opening ? 200 : 180, easing: "cubic-bezier(.22,.7,.25,1)", fill: "both" } as const;
    const animations = members.map((item, index) => item.animate(opening ? frames[index] : frames[index].reverse(), timing));
    const countFrames = [
      { width, marginLeft: "0px", opacity: 1 },
      { width: "0px", marginLeft: "-" + getComputedStyle(button).columnGap, opacity: 0 },
    ];
    animations.push(counter.animate(opening ? countFrames : countFrames.reverse(), timing));
    motions.set(project.id, { opening, animations });
    await Promise.allSettled(animations.map(animation => animation.finished));
    if (motions.get(project.id)?.animations !== animations) return;
    motions.delete(project.id);
    animations.forEach(animation => animation.cancel());
    if (!opening && node.isConnected && projects.some(p => p.id === project.id && !p.collapsed)) {
      await projectActions.toggle(project.id);
    }
  }

  function scrollTabs(event: WheelEvent) {
    if (!list || event.ctrlKey || event.deltaX || !event.deltaY || list.scrollWidth <= list.clientWidth) return;
    const before = list.scrollLeft;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? list.clientWidth : event.deltaMode ? 22 : 1;
    list.scrollLeft += event.deltaY * unit;
    if (list.scrollLeft !== before) event.preventDefault();
  }

  function fadeEdges(node: HTMLElement) {
    const strip = node.parentElement!;
    strip.classList.toggle("more-left", node.scrollLeft > 1);
    strip.classList.toggle("more-right", node.scrollWidth - node.clientWidth - node.scrollLeft > 1);
  }

  // The label owns one continuous capsule. Measure in layout coordinates so that
  // scrolling or dragging a member doesn't stretch the project's background.
  $effect(() => {
    const node = list;
    if (!node) return;
    // A project can gain its neighbor without changing the order of the tabs.
    void entries;
    void home;
    const items = node.querySelectorAll<HTMLElement>("[data-strip-item]");
    const groups: { label: HTMLElement; last: HTMLElement }[] = [];
    const target = openingId ?? currentId;
    const tab = node.querySelector<HTMLElement>(`[data-tab-id="${target}"]`)?.parentElement;
    let activeLabel: HTMLElement | undefined;
    for (const item of items) {
      if (item.hasAttribute("data-strip-label")) {
        groups.push({ label: item, last: item });
      } else if (item.hasAttribute("data-strip-project")) {
        const group = groups.at(-1);
        if (group && group.label.dataset.stripProject === item.dataset.stripProject) {
          group.last = item;
          if (tab === item) activeLabel = group.label;
        }
      }
    }

    const layout = () => {
      const widths = groups.map(({ label, last }) => last.offsetLeft + last.offsetWidth - label.offsetLeft);
      groups.forEach(({ label }, i) => label.style.setProperty("--project-width", widths[i] + "px"));
      const strip = node.parentElement!;
      strip.style.setProperty("--tabs-start", node.offsetLeft + "px");
      strip.style.setProperty("--tabs-end", node.offsetLeft + node.clientWidth + "px");
      fadeEdges(node);
      if (!tab || tabGesture.current?.dragging) return;
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (activeLabel && tab.offsetLeft + tab.offsetWidth - activeLabel.offsetLeft <= node.clientWidth) {
        activeLabel.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };
    layout();
    const resize = new ResizeObserver(layout);
    resize.observe(node);
    if (groups.length) items.forEach(item => resize.observe(item));
    const names = new ResizeObserver(changes => {
      for (const { target } of changes) target.classList.toggle("clipped", target.scrollWidth > target.clientWidth);
    });
    node.querySelectorAll(".tab-button .name").forEach(name => names.observe(name));
    return () => { resize.disconnect(); names.disconnect(); };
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
      openInFileManager, openInEditor, openInTerminal,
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
      ...(actions.editor ? [{ kind: "item" as const, icon: "code-xml" as const, ...actions.editor }] : []),
      ...(actions.terminal ? [{ kind: "item" as const, icon: menuIcons.terminal, ...actions.terminal }] : []),
      { kind: "sep" },
      { kind: "swatches", label: "Repository Tab Tag", choices: [
        { label: "No Tag", icon: menuPaths.tag, checked: selected === null, run: () => actions.tag(null) },
        ...REPOSITORY_TAB_TAGS.map(({ id }) => ({
          ...prefs.repositoryTabTagStyle(id), checked: selected === id, run: () => actions.tag(id),
        })),
      ] },
      { kind: "item", label: "Customize Folder Tags…", icon: menuIcons.tag, run: customizeTags },
      { kind: "sep" },
      { kind: "sub", label: "Add Tab to Project", icon: menuIcons.folder, entries: [
        { label: "New Project", icon: "folder-plus", run: () => void createAndEdit(path) },
        ...projects.filter(item => item !== project).map(item => ({
          id: item.id, label: item.name || "Unnamed Project", run: () => void projectActions.moveTab(path, item.id, null),
        })),
      ] },
      ...(project ? [{ kind: "item" as const, label: "Remove from Project", icon: "minus" as const,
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
      { kind: "sep" },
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
      { kind: "item", label: "Ungroup Tabs", icon: "layers", run: () => projectActions.ungroup(project.id) },
      { kind: "item", label: "Close Project", icon: menuIcons.bad, run: () => projectActions.close(project.id) },
      { kind: "sep" },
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
      <LucideIcon name="chevron-down" size={16} />
    </button>
  {/if}
  <div class="list" data-repo-tab-list role="toolbar" aria-label="Repository tabs" bind:this={list}
    onscroll={event => fadeEdges(event.currentTarget)} onwheel={scrollTabs}
    class:reordering={!!offsets} class:settling class:grouped={projects.length > 0}
    onfocusout={(event) => { if (!list?.contains(event.relatedTarget as Node | null)) focused = null; }}>
    {#each entries as entry, index (entry.key)}
      {@const offset = dragOffset(entry.key, index, "tab" in entry ? entry.project : entry.header)}
      {#if "header" in entry}
        {@const project = entry.header}
        {@const name = project.name ? `${project.name} project` : "Unnamed project"}
        {@const count = project.paths.length}
        {@const color = prefs.repositoryTabTagStyle(project.color).color}
        <div class="project" class:collapsed={project.collapsed} class:active-project={project.id === activeProjectId} class:project-dragging={offset !== undefined} role="presentation"
          class:drop-into={groupDrag?.destination?.project === project.id && groupDrag.destination.before === null}
          data-strip-item={entry.key} data-strip-path={project.paths[0]} data-strip-project={project.id} data-strip-label
          style:--project-color={color}
          style:transform={offset === undefined ? undefined : `translateX(${Math.round(offset)}px)`}>
          <button class="project-button" data-project-button type="button"
            aria-label={project.collapsed ? `${name}, ${count} hidden ${count === 1 ? "tab" : "tabs"}` : name}
            aria-expanded={!project.collapsed}
            title={(project.collapsed ? "Expand " : "Collapse ") + (project.name || "project")} tabindex={focusId === entry.key ? 0 : -1}
            onclick={event => toggleGroup(project, event.currentTarget)} onfocus={() => focused = entry.key}
            onkeydown={event => tabKey(event, undefined, project)}
            oncontextmenu={event => { event.preventDefault(); showProjectContext(event.currentTarget, project.id); }}
            onpointerdown={event => beginTabDrag(event, entry.key, entryIds, {
              canSwitch, activate: async () => {}, isCurrent: () => true, move: async () => {},
              moveProject: target => projectActions.move(project.id, target.before),
            })}>
            <span class="symbol" aria-hidden="true">
              <LucideIcon name="layers" size={14} />
              <LucideIcon name={project.collapsed ? "chevron-right" : "chevron-down"} size={14} />
            </span>
            {#if project.name}<span class="project-name">{project.name}</span>{/if}
            <span class="counter" aria-hidden="true"><small>{count}</small></span>
          </button>
        </div>
      {:else}
      {@const { tab, project } = entry}
      {@const selected = tab.id === currentId}
      {@const opening = tab.id === openingId}
      {@const tag = prefs.repositoryTabTag(tab.repo.canonicalPath)}
      {@const number = shownTabs.indexOf(tab) + 1}
      {@const hasShortcut = shownTabs.length > 1 && number <= 9}
      <div class="item" class:selected class:in-active-project={!!project && project.id === activeProjectId} class:dragging={!!offsets && tab.id === tabGesture.current?.id} role="presentation"
        class:project-dragging={!!groupDrag && offset !== undefined}
        data-strip-item={tab.id} data-strip-path={tab.repo.canonicalPath} data-strip-project={project?.id}
        style:transform={offset === undefined ? undefined : `translateX(${Math.round(offset)}px)`}>
        <button class="tab-button" class:tagged={!!tag} aria-current={selected} aria-busy={opening || undefined}
          style:--tag-color={tag ? prefs.repositoryTabTagStyle(tag).color : undefined}
          aria-controls={isPending(tab) ? undefined : `repo-panel-${tab.id}`}
          aria-keyshortcuts={hasShortcut ? `${mac ? "Meta" : "Control"}+${number}` : undefined}
          tabindex={tab.id === focusId ? 0 : -1} data-tab-id={tab.id} data-tab-path={tab.repo.path}
          use:tooltip={() => describe(tab)}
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
          {:else}
            <LucideIcon name="folder" size={14} />
            {#if showNumbers && hasShortcut}
              <span class="number" aria-hidden="true">{number}</span>
            {/if}
          {/if}
          <span class="name">{tab.repo.name}</span>
          {#if hasShortcut && showHints}
            <kbd aria-hidden="true">{mac ? "⌘" : "Ctrl+"}{number}</kbd>
          {/if}
        </button>
        <button class="control close" tabindex={selected ? 0 : -1} aria-label={`Close ${tab.repo.name} tab`}
          title={`Close ${tab.repo.name} tab`} oncontextmenu={(event) => showContext(event, tab)}
          onclick={(event) => {
            const closing = close(tab.id);
            if (event.detail === 0) void withTabFocus(closing);
          }}>
          <LucideIcon name="x" size={14} />
        </button>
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
          <LucideIcon name="house" size={14} />
          <span class="name">Oxbow Home</span>
        </button>
        <button class="control close" tabindex={homeSelected ? 0 : -1} aria-label="Close Oxbow Home tab"
          title="Close Oxbow Home tab" onclick={() => void withTabFocus(closeHome())}>
          <LucideIcon name="x" size={14} />
        </button>
      </div>
    {/if}
  </div>
  <button class="control add" onclick={() => openRecent()} aria-label="Open recent repository" aria-haspopup="dialog"
    title={withKeys("Open Recent…", combo("openRecent"))}>
    <LucideIcon name="plus" size={20} />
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
  .strip {
    position: relative;
    isolation: isolate;
    --track: var(--theme-tab-strip, var(--surface-toolbar));
    --muted-tab: color-mix(in srgb, var(--text) 65%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 62%, var(--track));
    --active-tab-name: var(--text);
    height: var(--repo-tabs-height);
    display: flex;
    align-items: center;
    gap: 2px;
    padding-inline: var(--repo-tabs-leading) var(--space-2);
    background: var(--track);
    box-shadow: inset 0 -1px color-mix(in srgb, var(--text) 8%, transparent);
    font-size: var(--text-heading);
  }
  :global(:root[data-theme="light"]:not([data-contrast="more"])) .strip {
    --muted-tab: color-mix(in srgb, var(--text) 52%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 49%, var(--track));
  }
  :global(:root[data-theme="light"]:not([data-contrast="more"])) kbd {
    color: color-mix(in srgb, var(--text) 50%, transparent);
    background-color: color-mix(in srgb, var(--text) 5%, transparent);
  }
  :global(:root[data-theme="dark"]) .strip {
    --muted-tab: color-mix(in srgb, var(--text) 55%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 56%, var(--track));
    --active-tab-name: color-mix(in srgb, var(--text) 70%, white);
  }
  .strip::before, .strip::after {
    content: "";
    position: absolute;
    inset-block: 0;
    width: 18px;
    z-index: 5;
    opacity: 0;
    pointer-events: none;
    background: linear-gradient(to right, color-mix(in srgb, var(--text) 14%, var(--track)), transparent);
  }
  .strip::before { left: var(--tabs-start); }
  .strip::after { left: var(--tabs-end); transform: translateX(-100%) scaleX(-1); }
  .strip:global(.more-left)::before, .strip:global(.more-right)::after { opacity: 1; }
  .list {
    position: relative;
    display: flex;
    align-items: center;
    flex: 0 1 auto;
    width: max-content;
    min-width: 0;
    height: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .update {
    display: flex;
    margin-inline-start: auto;
  }
  .item {
    position: relative;
    z-index: 0;
    flex: 0 1 241px;
    width: 241px;
    min-width: 106px;
    height: 36px;
    display: flex;
    align-items: center;
    overflow: hidden;
    container-type: inline-size;
  }
  .item:has(+ .item) { margin-right: -1px; }
  .grouped .item { min-width: 128px; }
  .item[data-strip-project] {
    --muted-tab: color-mix(in srgb, var(--text) 56%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 56%, var(--track));
  }
  :global(:root[data-theme="dark"]:not([data-contrast="more"])) .item[data-strip-project]:not(.in-active-project) {
    --muted-tab: color-mix(in srgb, var(--text) 58%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 60%, var(--track));
  }
  :global(:root[data-contrast="more"]) .item[data-strip-project]:not(.in-active-project) {
    --muted-tab: color-mix(in srgb, var(--text) 72%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 74%, var(--track));
  }
  .item[data-strip-project].in-active-project {
    --muted-tab: color-mix(in srgb, var(--text) 68%, var(--track));
    --tab-name: color-mix(in srgb, var(--text) 74%, var(--track));
  }
  .item[data-strip-project]:has(+ .item:not([data-strip-project])) {
    margin-right: 6px;
  }
  .project {
    position: relative;
    flex: none;
    height: 36px;
    display: flex;
    align-items: center;
  }
  .project:first-child { margin-left: 2px; }
  .project:not(:first-child) { margin-left: 6px; }
  .project.collapsed:has(+ .item) { margin-right: 6px; }
  .project::before {
    content: "";
    position: absolute;
    inset: 1px auto 1px 0;
    width: var(--project-width, 100%);
    border-radius: 10px;
    background: color-mix(in srgb, var(--project-color) 10%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 22%, transparent);
    pointer-events: none;
  }
  .project.active-project::before {
    background: color-mix(in srgb, var(--project-color) 18%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 36%, transparent);
  }
  :global(:root[data-theme="dark"]:not([data-contrast="more"])) .project::before {
    background: color-mix(in srgb, var(--project-color) 11%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 24%, transparent);
  }
  :global(:root[data-theme="dark"]:not([data-contrast="more"])) .project.active-project::before {
    background: color-mix(in srgb, var(--project-color) 20%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 38%, transparent);
  }
  :global(:root[data-contrast="more"]) .project::before {
    background: color-mix(in srgb, var(--project-color) 16%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 36%, transparent);
  }
  :global(:root[data-contrast="more"]) .project.active-project::before {
    background: color-mix(in srgb, var(--project-color) 24%, var(--track));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--project-color) 52%, transparent);
  }
  .project-button {
    --project-gap: 5px;
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--project-gap);
    height: 34px;
    max-width: 132px;
    padding: 0 10px 0 11px;
    background: transparent;
    border: 0;
    border-radius: 10px 0 0 10px;
    color: color-mix(in srgb, var(--text) 60%, var(--track));
    font-size: var(--text-body);
    font-weight: 600;
  }
  :global(:root[data-contrast="more"]) .project-button {
    color: color-mix(in srgb, var(--text) 78%, var(--track));
  }
  .project.active-project .project-button,
  .project-button:is(:hover, :focus-visible) {
    color: var(--text);
  }
  .project.collapsed .project-button { border-radius: 10px; }
  .control:hover { background-color: var(--hover-wash); }
  .control:active { background-color: var(--press-wash); }
  .project-button:hover { background-color: color-mix(in srgb, var(--project-color) 16%, transparent); }
  .project-button:active { background-color: color-mix(in srgb, var(--project-color) 24%, transparent); }
  .project-button:focus-visible, .close:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--accent);
  }
  .drop-into .project-button { box-shadow: inset 0 0 0 2px var(--project-color); }
  .project-button :global(svg) { flex: none; }
  .symbol {
    flex: none;
    display: grid;
    place-items: center;
    opacity: 0.72;
    color: color-mix(in srgb, var(--project-color) 78%, var(--text));
  }
  .project.active-project .symbol,
  .project-button:is(:hover, :focus-visible) .symbol {
    opacity: 1;
  }
  :global(:root[data-theme="dark"]) .symbol {
    color: color-mix(in srgb, var(--project-color) 85%, white);
  }
  .symbol :global(svg) { grid-area: 1/1; }
  .symbol :global(svg:last-child), .project-button:is(:hover, :focus-visible) .symbol :global(svg:first-child) { opacity: 0; }
  .project-button:is(:hover, :focus-visible) .symbol :global(svg:last-child) { opacity: 1; }
  .counter { display: flex; flex: none; overflow: hidden; }
  .project:not(.collapsed) .counter { width: 0; margin-left: calc(-1 * var(--project-gap)); opacity: 0; }
  .counter small {
    flex: none;
    min-width: 16px;
    padding: 0 4px;
    line-height: 16px;
    text-align: center;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: color-mix(in srgb, var(--text) 68%, var(--track));
    background: color-mix(in srgb, var(--project-color) 18%, transparent);
    border-radius: var(--radius-pill);
  }
  .project.active-project .counter small,
  .project-button:is(:hover, :focus-visible) .counter small {
    color: var(--text);
    background: color-mix(in srgb, var(--project-color) 26%, transparent);
  }
  .project-name, .name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .tab-button .name {
    text-overflow: clip;
    color: var(--tab-name);
  }
  .item:not(.selected):is(:hover, :focus-within) .name { color: color-mix(in srgb, var(--text) 85%, var(--track)); }
  .selected .name { color: var(--active-tab-name); }
  .name:global(.clipped) { mask-image: linear-gradient(to right, black max(0%, 100% - 18px), transparent); }
  .selected .tab-button > :global(svg) { stroke-width: 2; color: var(--tag-color, var(--text)); }
  :global(:root[data-theme="dark"]) .selected .tab-button:not(.tagged) > :global(svg) { filter: brightness(1.17); }
  :global(:root[data-theme="light"]) .selected .tab-button:not(.tagged) > :global(svg) { filter: brightness(.8); }
  .drop-marker {
    position: absolute;
    z-index: 3;
    inset: 4px auto 4px 1px;
    width: 2px;
    border-radius: var(--radius-pill);
    background: var(--accent);
    pointer-events: none;
  }
  .item:hover { z-index: 1; }
  .item.selected { z-index: 2; }
  .project.project-dragging, .item.project-dragging { z-index: 4; }
  .list.reordering .item { transition: transform 200ms ease; }
  .list.reordering:not(.settling) .item.dragging { transition: none; }
  .list.reordering .item.dragging {
    z-index: 3;
    overflow: visible;
  }
  .list.reordering .item:not(.dragging) { pointer-events: none; }
  .item.dragging::before { box-shadow: var(--glass-shadow); }
  @media (prefers-reduced-motion: reduce) {
    .list.reordering .item { transition: none; }
  }

  .item::before {
    content: "";
    position: absolute;
    inset: 4px 1.5px;
    border-radius: 7px;
    pointer-events: none;
  }
  .item[data-strip-project]::before {
    inset: 4px 3px;
  }
  .item:not(.selected):hover::before { background: color-mix(in srgb, var(--text) 5%, transparent); }
  :global(:root[data-theme="dark"]) .item:not(.selected):hover::before {
    background: color-mix(in srgb, var(--text) 7%, transparent);
  }
  .item:not(.selected):has(.tab-button:active)::before { background: var(--press-wash); }
  .item.selected::before {
    background: color-mix(in srgb, var(--text) 10%, var(--win));
    box-shadow: 0 2px 5px rgb(0 0 0 / 14%), 0 1px 1.5px rgb(0 0 0 / 10%), inset 0 0 0 1px color-mix(in srgb, var(--text) 22%, transparent), inset 0 1px 0 rgb(255 255 255 / 85%);
  }
  :global(:root[data-theme="dark"]) .item.selected::before {
    background: color-mix(in srgb, var(--text) 19%, var(--track));
    box-shadow: 0 1px 2.5px rgb(0 0 0 / 36%), inset 0 0 0 1px color-mix(in srgb, var(--text) 16%, transparent), inset 0 1px 0 rgb(255 255 255 / 10%);
  }
  :global(:root[data-contrast="more"]) .item.selected::before {
    background: color-mix(in srgb, var(--text) 15%, var(--track));
    box-shadow: inset 0 0 0 1.5px var(--text);
  }
  .item:has(.tab-button:is(:focus-visible, :global(.key-focus)))::before {
    box-shadow: inset 0 0 0 2px var(--accent);
  }
  .list:not(.reordering) .item:not(.selected, :hover):not([data-strip-project]:has(+ .item:not([data-strip-project]))):has(+ .item:not(.selected, :hover))::after {
    content: "";
    position: absolute;
    right: 0;
    height: 12px;
    width: 1px;
    background: color-mix(in srgb, var(--text) 10%, transparent);
    pointer-events: none;
  }
  .list:not(.reordering) .item[data-strip-project]:not(.selected, :hover):has(+ .item[data-strip-project]:not(.selected, :hover))::after {
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }
  .tab-button, .control {
    position: relative;
    display: flex;
    align-items: center;
    border: 0;
    border-radius: var(--radius-s);
    background-color: transparent;
    color: var(--text2);
    font: inherit;
  }
  .tab-button {
    align-self: stretch;
    flex: 1;
    min-width: 0;
    gap: 5px;
    padding: 0 var(--space-2) 0 13px;
    color: var(--muted-tab);
    text-align: left;
    letter-spacing: -0.2px;
  }
  .tab-button:is(:focus-visible, :global(.key-focus)) { outline: none; }
  .tab-button > :global(svg) {
    flex: none;
    color: var(--tag-color, currentColor);
    fill: var(--tag-color, none);
  }
  .spinner {
    flex: 0 0 12px;
    height: 12px;
    margin-inline: 1px;
    border-radius: 50%;
    border: 1.5px solid color-mix(in srgb, var(--text2) 30%, transparent);
    border-top-color: var(--accent);
    border-right-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .number, kbd {
    flex: none;
    border-radius: var(--radius-m);
    background: color-mix(in srgb, var(--text) 5%, transparent);
    color: var(--muted-tab);
    font: 14px/18px var(--font);
    font-variant-numeric: tabular-nums;
    letter-spacing: normal;
    text-align: center;
  }
  kbd {
    margin-left: auto;
    padding: 0 6px;
    color: color-mix(in srgb, var(--text) 56%, transparent);
    background-color: color-mix(in srgb, var(--text) 4%, transparent);
  }
  .number { display: none; }
  .control {
    flex: none;
    justify-content: center;
    padding: 0;
    width: 28px;
    height: 28px;
  }
  .close {
    position: absolute;
    right: 9px;
    width: 18px;
    height: 18px;
    opacity: 0;
    pointer-events: none;
    color: var(--muted-tab);
  }
  .item:is(.selected, :hover, :focus-within) .tab-button {
    padding-right: 28px;
    color: var(--text);
  }
  .item:is(.selected, :hover, :focus-within) .close {
    opacity: 1;
    pointer-events: auto;
  }
  .close:hover, .add { color: var(--text); }
  .add :global(svg) { stroke-width: 1.3; }
  @media (prefers-reduced-motion: no-preference) {
    .item::before, .project-button, .control, .tab-button, .name { transition: background-color 100ms ease, color 100ms ease; }
    .project::before { transition: background-color 120ms ease, box-shadow 120ms ease; }
    .close, .symbol, .symbol :global(svg), .strip::before, .strip::after { transition: opacity 100ms ease, background-color 100ms ease; }
    /* Each active repository mounts its own strip. */
    .item.selected::before { animation: select-tab 120ms ease; }
  }
  @keyframes select-tab { from { opacity: 0; } }
  @container (max-width: 164px) {
    .tab-button { font-size: var(--text-body); padding-left: var(--space-2); }
    .close { right: 5px; }
    kbd, .tab-button:has(.number) > :global(svg) { display: none; }
    .number { display: block; width: 14px; font-size: var(--text-small); }
  }
</style>
