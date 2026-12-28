import type { ProjectChange, ProjectUpdate, RepoNotice, RepoProject, RepoSessionId, RepoTabOpen } from "./api";
import { openInFileManagerLabel } from "./openFile.ts";
import type { RepositoryTabTagId } from "./repositoryTabTags";
import { moveProjectTab, normalizeProjectLayout, projectForPath, readProjects, visibleRepoTabs, type OpenRepoProject, type ProjectLayout } from "./repoProjects.ts";
import type { History, RepoSummary, TrustFinding } from "./types";

type Answer = "trust" | "restricted";

export interface OpenTab {
  id: RepoSessionId;
  repo: RepoSummary;
  history: History;
}

/** A repository restored from the last session. Its screen opens the first time it is shown. */
export interface PendingTab {
  id: RepoSessionId;
  repo: RepoSummary;
  pending: true;
}

export type ShownTab = OpenTab | PendingTab;

export function isPending(tab: ShownTab): tab is PendingTab {
  return "pending" in tab;
}

export interface TabLayout {
  paths: string[];
  active: string | null;
  canonicalPaths?: Record<string, string>;
  projects?: OpenRepoProject[];
  catalogProjects?: true;
}

const LAYOUT_KEY = "oxbow.repoTabs.layout";

export function readTabLayout(storage?: Pick<Storage, "getItem">): TabLayout | null {
  try {
    const layout = JSON.parse((storage ?? localStorage).getItem(LAYOUT_KEY) ?? "null");
    if (Array.isArray(layout?.paths) && layout.paths.every((path: unknown) => typeof path === "string" && path)
      && (layout.active === null || layout.paths.includes(layout.active))) {
      if ("projects" in layout) layout.projects = readProjects(layout.projects);
      return layout;
    }
  } catch { /* An unavailable or invalid layout falls back to the last repository. */ }
  return null;
}

function tabLayout(tabs: readonly ShownTab[], active: RepoSessionId | null, projects: readonly OpenRepoProject[] = []): TabLayout {
  const layout: TabLayout = {
    paths: tabs.map(tab => tab.repo.path),
    active: tabs.find(tab => tab.id === active)?.repo.path ?? null,
  };
  // Keep aliases usable for reopening while restored tabs already know their folder identity.
  const aliases = tabs.filter(({ repo }) => repo.canonicalPath !== repo.path);
  if (aliases.length) layout.canonicalPaths = Object.fromEntries(aliases.map(({ repo }) => [repo.path, repo.canonicalPath]));
  if (projects.length) {
    layout.projects = [...projects];
    layout.catalogProjects = true;
  }
  return layout;
}

export function saveTabLayout(tabs: readonly ShownTab[], active: RepoSessionId | null, storage?: Pick<Storage, "setItem">, projects?: readonly OpenRepoProject[]) {
  writeTabLayout(tabLayout(tabs, active, projects), storage);
}

function writeTabLayout(layout: TabLayout, storage?: Pick<Storage, "setItem">) {
  try {
    (storage ?? localStorage).setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch { /* Storage may be unavailable. */ }
}

function withoutWorktree(layout: TabLayout, path: string): TabLayout {
  const paths = layout.paths.filter(folder => folder !== path && layout.canonicalPaths?.[folder] !== path);
  if (paths.length === layout.paths.length) return layout;
  const aliases = Object.entries(layout.canonicalPaths ?? {}).filter(([folder]) => paths.includes(folder));
  return {
    ...layout,
    paths,
    active: layout.active !== null && paths.includes(layout.active) ? layout.active : null,
    canonicalPaths: aliases.length ? Object.fromEntries(aliases) : undefined,
    projects: layout.projects?.map(project => ({
      ...project, paths: project.paths.filter(member => member !== path),
    })).filter(project => project.paths.length),
  };
}

export function removeSavedWorktree(path: string, storage?: Pick<Storage, "getItem" | "setItem">) {
  const layout = readTabLayout(storage);
  if (!layout) return;
  const next = withoutWorktree(layout, path);
  if (next !== layout) writeTabLayout(next, storage);
}

export function repoTabActions(tab: ShownTab, count: number, actions: {
  copyPath(path: string): void;
  openInFileManager(tab: ShownTab): void;
  openInEditor?: (id: RepoSessionId) => void;
  openInTerminal(id: RepoSessionId): void;
  close(id: RepoSessionId): void;
  closeOthers(id: RepoSessionId): void;
  saveTag(path: string, id: RepositoryTabTagId | null): void;
}, platform?: string) {
  return {
    copy: { label: "Copy Repository Path", run: () => actions.copyPath(tab.repo.path) },
    openInFileManager: { label: openInFileManagerLabel(platform), run: () => actions.openInFileManager(tab) },
    editor: isPending(tab) || !actions.openInEditor ? null : {
      label: "Open Repository in Editor", run: () => actions.openInEditor?.(tab.id),
    },
    terminal: isPending(tab) ? null : { label: "Open in Terminal", run: () => actions.openInTerminal(tab.id) },
    tag: (id: RepositoryTabTagId | null) => actions.saveTag(tab.repo.canonicalPath, id),
    close: { label: "Close Tab", run: () => actions.close(tab.id) },
    others: { label: "Close Other Tabs", off: count < 2, run: () => actions.closeOthers(tab.id) },
  };
}

interface TabBackend {
  open(path: string, answer?: Answer): Promise<RepoTabOpen>;
  history(id: RepoSessionId): Promise<History>;
  activate(id: RepoSessionId): Promise<void>;
  publish(id: RepoSessionId): Promise<void>;
  close(id: RepoSessionId): Promise<void>;
  closeBatch(ids: RepoSessionId[], active: RepoSessionId | null, previous: RepoSessionId | null, project?: ProjectChange): Promise<void>;
  updateProjects(change: ProjectUpdate): Promise<void>;
}

/** Shown when a sheet is already open, so a new repository is not dropped without a word. */
export const DIALOG_IN_THE_WAY = "Close the open dialog first.";

interface WindowHooks {
  show(tabs: readonly ShownTab[], active: RepoSessionId | null, highlighted: RepoSessionId | null, projects: readonly OpenRepoProject[]): void;
  repoSelected?(): void;
  showHome?(): void;
  releaseProject?(id: string): void;
  restoreProjects?(layout: TabLayout): Promise<TabLayout>;
  canSwitch(): boolean;
  /** Why a switch is refused, when the user should hear it. Null stays quiet, as a mode change does. */
  switchProblem?(): string | null;
  beforeClose(id: RepoSessionId): Promise<boolean>;
  beforeCloseBatch(ids: readonly RepoSessionId[]): Promise<boolean>;
  whileClosing(run: () => Promise<void>): Promise<void>;
  notice(notice: RepoNotice): void;
  /** Open a restored repository the first time its tab is shown. */
  restored: OpenFrom;
}

export interface OpenFrom {
  background?: boolean;
  opened?(repo: RepoSummary): void;
  live(): boolean;
  trust(name: string, findings: TrustFinding[]): Promise<Answer | null>;
  reopened(id: RepoSessionId, repo: RepoSummary): void | Promise<void>;
  fail(path: string, error: unknown): Promise<void>;
}

interface PendingOpen {
  claim: number;
  done: Promise<void>;
}

/** Owns this window's backend sessions. A restored tab stays in the strip and opens the first time it is shown. */
export class RepoTabs {
  #tabs: ShownTab[] = [];
  #projects: OpenRepoProject[] = [];
  #active: RepoSessionId | null = null;
  /** Remember the saved selection until a repository opens or that tab is removed. */
  #savedActive: RepoSessionId | null = null;
  /** The latest tab selection while its open or activation is in flight. */
  #armed: RepoSessionId | null = null;
  /** Bumped when the user picks another tab, so an open already in flight does not take focus. */
  #focusToken = 0;
  #loading = new Map<RepoSessionId, PendingOpen>();
  #nextPending = 0;
  #queue = Promise.resolve();
  #opens = Promise.resolve();
  #closed = new Set<RepoSessionId>();
  #opening = false;
  #early = new Map<RepoSessionId, RepoNotice[]>();
  #disposed = false;
  #enabled = true;
  #hiddenLayout: TabLayout | null = null;

  #backend: TabBackend;
  #hooks: WindowHooks;

  constructor(backend: TabBackend, hooks: WindowHooks) {
    this.#backend = backend;
    this.#hooks = hooks;
  }

  #serialize(run: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(() => { if (!this.#disposed) return run(); });
    this.#queue = next.catch(() => {});
    return next;
  }

  get settled() { return this.#queue; }
  get layoutActive() {
    const id = this.#active ?? this.#savedActive;
    return this.visibleTabs.some(tab => tab.id === id) ? id : null;
  }
  get projects() { return this.#projects; }
  get visibleTabs() { return visibleRepoTabs(this.#tabs, this.#projects); }

  /** Home takes focus while the last repository remains active on the backend. */
  selectHome() {
    this.#focusToken += 1;
    this.#armed = null;
    this.#show();
  }

  async setMode(enabled: boolean, closed: readonly RepoSessionId[] = [], savedLayout: TabLayout | null = null) {
    if (!enabled && this.#enabled) {
      this.#hiddenLayout = savedLayout ?? tabLayout(this.#tabs, this.layoutActive, this.#projects);
      this.#projects = [];
    }
    this.#enabled = enabled;
    this.#forget(closed);
    let selection: ShownTab | undefined;
    if (!enabled) this.#forget(this.#tabs.filter(isPending).map(tab => tab.id));
    else if (this.#hiddenLayout) {
      const hidden = this.#hiddenLayout;
      const { paths, active, canonicalPaths, projects } = hidden.projects?.length && this.#hooks.restoreProjects
        ? await this.#hooks.restoreProjects(hidden) : hidden;
      if (!this.#enabled || this.#hiddenLayout !== hidden || this.#disposed) return;
      this.#hiddenLayout = null;
      const remaining = this.#tabs.slice();
      const restored = paths.map(path => {
        const canonical = canonicalPaths?.[path] ?? path;
        const at = remaining.findIndex(tab => tab.repo.path === path || tab.repo.canonicalPath === canonical);
        return at < 0 ? this.#placeholder(path, canonical) : remaining.splice(at, 1)[0];
      });
      const saved = active === null ? undefined : restored[paths.indexOf(active)];
      this.#savedActive = saved?.id ?? null;
      if (this.#active === null) selection = saved ?? restored.at(-1);
      this.#tabs = [...restored, ...remaining];
      this.#applyProjects(projects ?? []);
      if (this.#active !== null && !this.visibleTabs.some(tab => tab.id === this.#active)) this.#hooks.showHome?.();
      if (selection && !this.visibleTabs.includes(selection)) selection = this.visibleTabs.at(-1);
      if (!selection && this.#active === null && this.#projects.length && !this.visibleTabs.length) this.#hooks.showHome?.();
    }
    if (this.#armed !== null && !this.#exists(this.#armed)) this.#armed = null;
    this.#show();
    if (selection) await this.activate(selection.id);
  }

  #forget(ids: readonly RepoSessionId[]) {
    for (const id of ids) this.#closed.add(id);
    this.#tabs = this.#tabs.filter(tab => !this.#closed.has(tab.id));
    if (this.#active !== null && this.#closed.has(this.#active)) this.#active = null;
    if (this.#armed !== null && this.#closed.has(this.#armed)) this.#armed = null;
    if (this.#savedActive !== null && this.#closed.has(this.#savedActive)) this.#savedActive = null;
  }

  #show() {
    if (this.#projects.length && this.#projects.some(project =>
      project.paths.some(path => !this.#tabs.some(tab => tab.repo.canonicalPath === path)))) {
      const layout = this.#projectLayout();
      const removed = this.#projects.filter(project => !layout.projects.some(next => next.id === project.id));
      this.#applyProjectLayout(layout);
      for (const project of removed) this.#hooks.releaseProject?.(project.id);
    }
    if (this.#active !== null) this.#savedActive = null;
    if (!this.#disposed) this.#hooks.show(this.#tabs, this.#active, this.#armed ?? this.#active, this.#projects);
  }

  #projectLayout(projects = this.#projects, keepMemberOrder = false) {
    return normalizeProjectLayout(this.#tabs.map(tab => tab.repo.canonicalPath), projects, keepMemberOrder);
  }

  #applyProjects(projects: OpenRepoProject[]) {
    this.#applyProjectLayout(this.#projectLayout(projects, true));
  }

  #applyProjectLayout(layout: ProjectLayout) {
    const positions = new Map(layout.paths.map((path, index) => [path, index]));
    this.#tabs = [...this.#tabs].sort((a, b) => positions.get(a.repo.canonicalPath)! - positions.get(b.repo.canonicalPath)!);
    this.#projects = layout.projects;
  }

  #projectUpdate(next: readonly OpenRepoProject[]): ProjectUpdate | undefined {
    const projects: RepoProject[] = [];
    for (const { id, name, color, paths } of next) {
      const previous = this.#projects.find(project => project.id === id);
      if (!previous || name !== previous.name || color !== previous.color ||
        paths.length !== previous.paths.length || paths.some((path, index) => path !== previous.paths[index])) {
        projects.push({ id, name, color, paths });
      }
    }
    const removed = this.#projects.filter(project => !next.some(item => item.id === project.id)).map(project => project.id);
    if (projects.length || removed.length) return { kind: "update", projects, removed };
  }

  async #saveProjects(next: readonly OpenRepoProject[]) {
    const change = this.#projectUpdate(next);
    if (change) await this.#backend.updateProjects(change);
  }

  #expandPath(path: string) {
    const project = projectForPath(this.#projects, path);
    if (project?.collapsed) {
      this.#projects = this.#projects.map(item => item === project ? { ...item, collapsed: false } : item);
    }
  }

  putProject(project: OpenRepoProject) {
    return this.#serialize(() => this.#putProject(project));
  }

  async #putProject(project: OpenRepoProject, restored = false) {
    const paths = this.#tabs.map(tab => tab.repo.canonicalPath);
    const members = new Set(project.paths);
    const start = paths.findIndex(path => members.has(path));
    if (start < 0) return;
    const projects = this.#projects.filter(item => item.id !== project.id).map(item => ({
        ...item, paths: item.paths.filter(path => !project.paths.includes(path)),
    }));
    const ordered = [...paths.slice(0, start), ...project.paths.filter(path => paths.includes(path)),
      ...paths.slice(start).filter(path => !members.has(path))];
    const layout = normalizeProjectLayout(ordered, [...projects, project]);
    if (!restored) await this.#saveProjects(layout.projects);
    this.#applyProjectLayout(layout);
    this.#show();
  }

  async reopenProject(project: RepoProject, from: OpenFrom): Promise<boolean> {
    const available = (path: string) => this.#tabs.some(tab => !isPending(tab) && tab.repo.canonicalPath === path);
    const overlaps = () => this.#projects.some(item => item.id !== project.id &&
      item.paths.some(path => project.paths.includes(path)));
    if (overlaps()) return false;
    for (const path of project.paths) {
      if (!available(path)) await this.open(path, { ...from, background: true });
      if (!available(path) || !from.live()) return false;
    }
    let first: ShownTab | undefined;
    await this.#serialize(async () => {
      if (!from.live() || !this.#enabled || overlaps() || !project.paths.every(available)) return;
      await this.#putProject({ ...project, collapsed: false }, true);
      first = this.#tabs.find(tab => tab.repo.canonicalPath === project.paths[0]);
    });
    if (!first) return false;
    await this.activate(first.id);
    return true;
  }

  ungroupProject(id: string) {
    return this.#serialize(async () => {
      this.#projects = this.#projects.filter(project => project.id !== id);
      this.#show();
    });
  }

  editProject(id: string, fields: Partial<Pick<RepoProject, "name" | "color">>) {
    return this.#serialize(async () => {
      const next = this.#projects.map(project => project.id === id ? { ...project, ...fields } : project);
      await this.#saveProjects(next);
      this.#projects = next;
      this.#show();
    });
  }

  moveIntoProject(path: string, id: string | null, before: string | null) {
    return this.#serialize(async () => {
      const movingActive = this.#tabs.some(tab => tab.id === this.#active && tab.repo.canonicalPath === path);
      const layout = moveProjectTab(this.#projectLayout(), path, id, before);
      await this.#saveProjects(layout.projects);
      this.#applyProjectLayout(layout);
      if (movingActive) this.#expandPath(path);
      this.#show();
    });
  }

  moveProject(id: string, before: string | null) {
    return this.#serialize(async () => {
      const project = this.#projects.find(item => item.id === id);
      if (!project || (before && project.paths.includes(before))) return;
      const paths = this.#tabs.map(tab => tab.repo.canonicalPath).filter(path => !project.paths.includes(path));
      const target = before && projectForPath(this.#projects, before)?.paths[0] || before;
      const index = target === null ? -1 : paths.indexOf(target);
      paths.splice(index < 0 ? paths.length : index, 0, ...project.paths);
      this.#applyProjectLayout(normalizeProjectLayout(paths, this.#projects));
      this.#show();
    });
  }

  async toggleProject(id: string, homeSelected = false) {
    let candidates: ShownTab[] | undefined;
    const original = this.#focusToken;
    await this.#serialize(async () => {
      const project = this.#projects.find(item => item.id === id);
      if (!project || this.#switchBlocked()) return;
      const active = this.#tabs.find(tab => tab.id === this.#active);
      this.#projects = this.#projects.map(item => item === project ? { ...item, collapsed: !item.collapsed } : item);
      if (active && !homeSelected && !project.collapsed && project.paths.includes(active.repo.canonicalPath)) {
        const positions = new Map(this.#tabs.map((tab, index) => [tab.id, index]));
        const index = positions.get(active.id)!;
        const distance = (tab: ShownTab) => Math.abs(positions.get(tab.id)! - index);
        candidates = this.visibleTabs.sort((a, b) => distance(a) - distance(b) || positions.get(b.id)! - positions.get(a.id)!);
      }
      this.#show();
    });
    if (!candidates || this.#focusToken !== original) return;
    for (const next of candidates) {
      if (!this.#exists(next.id)) continue;
      const before = this.#focusToken;
      await this.activate(next.id);
      if (this.#focusToken !== before + 1 || this.visibleTabs.some(tab => tab.id === this.#active)) return;
    }
    this.#hooks.showHome?.();
  }

  #exists(id: RepoSessionId) {
    return !this.#closed.has(id) && this.#tabs.some(tab => tab.id === id);
  }

  #pending(id: RepoSessionId): PendingTab | undefined {
    const tab = this.#tabs.find(tab => tab.id === id);
    return tab && isPending(tab) ? tab : undefined;
  }

  #placeholder(path: string, canonicalPath: unknown): PendingTab {
    this.#nextPending -= 1;
    const name = path.split(/[/\\]/).filter(Boolean).pop() ?? path;
    return {
      id: this.#nextPending,
      pending: true,
      repo: { name, path, canonicalPath: typeof canonicalPath === "string" && canonicalPath ? canonicalPath : path, restricted: [], untrusted: null },
    };
  }

  #pick(id: RepoSessionId | null) {
    const claim = ++this.#focusToken;
    this.#armed = id;
    this.#show();
    return claim;
  }

  #clearPick(claim: number) {
    if (claim !== this.#focusToken || this.#armed === null) return;
    this.#armed = null;
    this.#show();
  }

  #loadPending(tab: PendingTab, claim: number): Promise<void> {
    const current = this.#loading.get(tab.id);
    if (current) {
      current.claim = claim;
      return current.done;
    }
    const request: PendingOpen = {
      claim,
      done: this.#enqueueOpen(tab.repo.path, this.#hooks.restored, () => request.claim, tab.id).finally(() => {
        this.#loading.delete(tab.id);
        this.#clearPick(request.claim);
      }),
    };
    this.#loading.set(tab.id, request);
    return request.done;
  }

  async #activate(id: RepoSessionId, claim: number) {
    const tab = this.#tabs.find(item => item.id === id);
    if (claim !== this.#focusToken || !tab || isPending(tab) || !this.#hooks.canSwitch()) return;
    if (this.#active !== id) {
      await this.#backend.activate(id);
      if (!this.#exists(id)) return;
      if (claim !== this.#focusToken && this.#active !== null && this.#exists(this.#active)) {
        await this.#backend.activate(this.#active);
        return;
      }
      this.#active = id;
    }
    if (this.#focusToken === claim) {
      this.#expandPath(tab.repo.canonicalPath);
      this.#hooks.repoSelected?.();
    }
    this.#show();
  }

  async activate(id: RepoSessionId) {
    if (!this.#exists(id) || this.#switchBlocked()) return;
    const claim = this.#pick(id);
    const pending = this.#pending(id);
    try {
      if (pending) await this.#loadPending(pending, claim);
      else await this.#serialize(() => this.#activate(id, claim));
    } finally {
      this.#clearPick(claim);
    }
  }

  async openFolder(tab: ShownTab, open: (id: RepoSessionId | null, path?: string) => Promise<void>) {
    if (!isPending(tab)) return open(tab.id);
    try {
      await open(null, tab.repo.path);
    } catch (error) {
      if (!error || typeof error !== "object" || !("kind" in error) || error.kind !== "repositoryNotRemembered"
        || !("message" in error) || typeof error.message !== "string") throw error;
      // Old layouts can outlive Recent Repositories. Open the tab through the normal trust checks.
      await this.activate(tab.id);
      const loaded = this.#tabs.find(next => !isPending(next) &&
        (next.repo.path === tab.repo.path || next.repo.canonicalPath === tab.repo.canonicalPath));
      if (!loaded) throw error.message;
      await open(loaded.id);
    }
  }

  async restore(layout: TabLayout, open: (path: string) => Promise<void>, explicit: string | null = null) {
    this.#tabs = layout.paths.map(path => this.#placeholder(path, layout.canonicalPaths?.[path]));
    this.#applyProjects(layout.projects ?? []);
    const path = explicit ?? layout.active ?? this.visibleTabs.at(-1)?.repo.path;
    this.#active = null;
    this.#savedActive = this.#tabs.find(tab => tab.repo.path === layout.active)?.id ?? null;
    this.#armed = null;
    if (!path && this.#projects.length) this.#hooks.showHome?.();
    this.#show();
    if (!this.#disposed && path) await open(path);
  }

  step(by: 1 | -1, fromHome = false) {
    const tabs = this.visibleTabs.filter(tab => this.#exists(tab.id));
    const at = tabs.findIndex(tab => tab.id === (this.#armed ?? (fromHome ? null : this.#active)));
    const next = at < 0 ? tabs.at(by === 1 ? 0 : -1) : tabs[(at + by + tabs.length) % tabs.length];
    return next ? this.activate(next.id) : Promise.resolve();
  }

  /** `to` is the tab's index after the move. The active repository stays where it is. */
  move(id: RepoSessionId, to: number) {
    return this.#serialize(async () => {
      const from = this.#tabs.findIndex(tab => tab.id === id);
      if (from < 0 || !this.#exists(id) || to < 0 || to >= this.#tabs.length || to === from) return;
      const next = this.#tabs.slice();
      const [tab] = next.splice(from, 1);
      next.splice(to, 0, tab);
      this.#tabs = next;
      this.#show();
    });
  }

  open(path: string, from: OpenFrom) {
    const claim = from.background ? this.#focusToken : this.#pick(null);
    return this.#enqueueOpen(path, from, () => claim);
  }

  #enqueueOpen(path: string, from: OpenFrom, claim: () => number, pending?: RepoSessionId) {
    const next = this.#opens.then(() => this.#open(path, from, claim, pending));
    this.#opens = next.catch(() => {});
    return next;
  }

  /** True when the open should stop. A dialog throws, so the new session is not dropped in silence. */
  #switchBlocked(): boolean {
    if (this.#hooks.canSwitch()) return false;
    const problem = this.#hooks.switchProblem?.();
    if (problem) throw new Error(problem);
    return true;
  }

  async #open(path: string, from: OpenFrom, claim: () => number, pending?: RepoSessionId) {
    const live = () => !this.#disposed && from.live() && (pending === undefined || this.#exists(pending));
    // Open Recent may already be reading the same folder when its restored tab is picked.
    const placeholder = pending ?? this.#tabs.find(tab => isPending(tab) && tab.repo.path === path)?.id;
    const focused = () => this.#focusToken === claim() || (pending === undefined && placeholder !== undefined &&
      this.#loading.get(placeholder)?.claim === this.#focusToken);
    const selecting = () => !from.background && focused();
    if (!live()) return;
    let owned: RepoSessionId | null = null;
    this.#opening = true;
    try {
      if (this.#switchBlocked()) return;
      let result = await this.#backend.open(path);
      if (result.kind === "untrusted") {
        const { name, untrusted } = result.repo;
        let asking: Promise<Answer | null> | undefined;
        await this.#serialize(async () => {
          if (live() && focused() && !this.#switchBlocked()) asking = from.trust(name, untrusted ?? []);
        });
        const answer = await asking;
        if (!answer || !live()) return;
        result = await this.#backend.open(path, answer);
      }
      if (result.kind === "otherWindow") {
        if (placeholder !== undefined && !from.background) await this.#serialize(async () => {
          if (!this.#pending(placeholder)) return;
          this.#forget([placeholder]);
          this.#show();
        });
        return;
      }
      if (result.kind === "untrusted") return;
      const { session: id, repo } = result;
      const matches = (tab: ShownTab) => this.#matchesPlaceholder(tab, path, repo)
        && (!from.background || tab.repo.canonicalPath === repo.canonicalPath);
      if (this.#exists(id)) {
        let reopened = false;
        await this.#serialize(async () => {
          if (!live()) return;
          if (selecting() && this.#exists(id)) {
            await this.#activate(id, claim());
            reopened = focused() && this.#active === id;
          }
          this.#dropPlaceholder(matches);
          this.#show();
        });
        if (reopened) await from.reopened(id, repo);
        if (live() && this.#exists(id)) from.opened?.(repo);
        return;
      }
      // Also reclaim an existing backend session if the WebView was reloaded.
      owned = id;
      if (!live() || this.#closed.has(id)) return;
      const history = await this.#backend.history(id);
      await this.#serialize(async () => {
        if (!live() || this.#closed.has(id) || this.#switchBlocked()) return;
        const attach = (force = false) => {
          const real: OpenTab = { id, repo, history };
          const at = this.#tabs.findIndex(matches);
          if (at >= 0) {
            const next = this.#tabs.slice();
            next[at] = real;
            this.#tabs = next;
          } else this.#tabs = [...this.#tabs, real];
          owned = null;
          from.opened?.(repo);
          if (force || selecting()) {
            this.#expandPath(repo.canonicalPath);
            this.#active = id;
            this.#armed = null;
            this.#hooks.repoSelected?.();
          } else if (this.#armed !== null && !this.#tabs.some(tab => tab.id === this.#armed)) this.#armed = null;
          this.#show();
          for (const notice of this.#early.get(id) ?? []) this.#hooks.notice(notice);
        };
        if (!this.#enabled && this.#active !== null) {
          if (!await this.#closeBatch([this.#active], id, () => attach(true)) && !this.#exists(id)) {
            const problem = this.#hooks.switchProblem?.();
            if (problem) throw new Error(problem);
          }
          return;
        }
        if (this.#enabled && !selecting()) await this.#backend.publish(id);
        if (!live() || this.#closed.has(id)) return;
        if (selecting()) {
          await this.#backend.activate(id);
          if (live() && !this.#closed.has(id)) {
            // Publish the tab before restoring focus so a newer pick can queue its activation.
            const previous = !focused() && this.#active !== null && this.#exists(this.#active) ? this.#active : null;
            if (!focused() && previous === null) this.#active = id;
            attach();
            if (previous !== null) await this.#backend.activate(previous);
          }
        } else attach();
      });
    } catch (error) {
      if (live()) {
        await this.#queue;
        if (live()) await from.fail(path, error);
      }
    } finally {
      this.#opening = false;
      this.#early.clear();
      if (owned !== null && !this.#closed.has(owned)) await this.#backend.close(owned);
    }
  }

  #matchesPlaceholder(tab: ShownTab, path: string, repo: RepoSummary) {
    return isPending(tab) && (tab.repo.path === path || tab.repo.path === repo.path ||
      tab.repo.canonicalPath === repo.canonicalPath);
  }

  #dropPlaceholder(matches: (tab: ShownTab) => boolean) {
    this.#tabs = this.#tabs.filter(tab => !matches(tab));
    if (this.#armed !== null && !this.#tabs.some(tab => tab.id === this.#armed)) this.#armed = null;
  }

  async #remove(id: RepoSessionId): Promise<string | null> {
    const at = this.#tabs.findIndex(tab => tab.id === id);
    if (at < 0) return null;
    this.#tabs = this.#tabs.filter(tab => tab.id !== id);
    if (this.#armed === id) this.#armed = null;
    if (id !== this.#active) {
      this.#show();
      return null;
    }
    this.#active = null;
    let pending: string | null = null;
    try {
      for (const next of [...this.#tabs.slice(at), ...this.#tabs.slice(0, at).reverse()]) {
        if (!this.#exists(next.id) || projectForPath(this.#projects, next.repo.canonicalPath)?.collapsed) continue;
        if (isPending(next)) {
          pending ??= next.repo.path;
          continue;
        }
        try {
          await this.#backend.activate(next.id);
          if (!this.#exists(next.id)) continue;
          this.#active = next.id;
          pending = null;
          break;
        } catch (error) {
          if (this.#exists(next.id)) throw error;
        }
      }
    } finally {
      if (this.#active === null && pending === null && this.#tabs.length && !this.visibleTabs.length) this.#hooks.showHome?.();
      this.#show();
    }
    return this.#active === null ? pending : null;
  }

  async #closeBatch(ids: RepoSessionId[], keep: RepoSessionId | null, after?: () => void,
    project?: Exclude<ProjectChange, ProjectUpdate>): Promise<boolean> {
    let closed = false;
    await this.#hooks.whileClosing(async () => {
      for (const id of ids) if (!await this.#hooks.beforeClose(id)) return;
      const real = ids.filter(id => !this.#pending(id));
      if (real.length && !await this.#hooks.beforeCloseBatch(real)) return;
      const layout = !project && this.#projects.length ? normalizeProjectLayout(
        this.#tabs.filter(tab => !ids.includes(tab.id)).map(tab => tab.repo.canonicalPath), this.#projects,
      ) : undefined;
      const change = project ?? (layout && this.#projectUpdate(layout.projects));
      if (real.length || change) {
        const previous = this.#active !== null && !this.#pending(this.#active) ? this.#active : null;
        await this.#backend.closeBatch(real, keep, previous, change);
      }
      if (project) {
        const id = project.kind === "save" ? project.project.id : project.id;
        this.#projects = this.#projects.filter(item => item.id !== id);
      }
      this.#forget(ids);
      if (layout) this.#applyProjectLayout(layout);
      if (after) after();
      else {
        this.#active = keep;
        if (keep === null && this.#tabs.length && !this.visibleTabs.length) this.#hooks.showHome?.();
        this.#show();
      }
      closed = true;
    });
    return closed;
  }

  async closeProject(id: string, remove: boolean) {
    let follow: ShownTab | undefined;
    let done = false;
    await this.#serialize(async () => {
      const project = this.#projects.find(item => item.id === id);
      if (!project || this.#switchBlocked()) return;
      const members = this.#tabs.filter(tab => project.paths.includes(tab.repo.canonicalPath));
      const active = this.#active;
      const closingActive = members.some(tab => tab.id === active);
      const first = this.#tabs.indexOf(members[0]);
      const neighbors = this.visibleTabs.filter(tab => !members.includes(tab));
      const candidate = neighbors.find(tab => this.#tabs.indexOf(tab) > first) ?? neighbors.at(-1);
      const ready = candidate && !isPending(candidate) ? candidate : neighbors.find(tab => !isPending(tab));
      const { collapsed: _collapsed, ...saved } = project;
      done = await this.#closeBatch(members.map(tab => tab.id), closingActive ? ready?.id ?? null : active,
        undefined, remove ? { kind: "delete", id } : { kind: "save", project: saved });
      if (done && closingActive && candidate && isPending(candidate)) follow = candidate;
    });
    if (follow) await this.activate(follow.id);
    return done;
  }

  close(id: RepoSessionId) {
    const claim = this.#focusToken;
    let follow: PendingTab | undefined;
    const done = this.#serialize(async () => {
      if (!this.#exists(id) || !this.#hooks.canSwitch()) return;
      if (this.#pending(id)) {
        await this.#closeBatch([id], this.#active);
        return;
      }
      const at = this.#tabs.findIndex(tab => tab.id === id);
      const neighbors = [...this.#tabs.slice(at + 1), ...this.#tabs.slice(0, at).reverse()]
        .filter(tab => this.#exists(tab.id) && !projectForPath(this.#projects, tab.repo.canonicalPath)?.collapsed);
      const next = neighbors[0];
      const keep = id === this.#active ? neighbors.find(tab => !isPending(tab))?.id ?? null : this.#active;
      const closingActive = id === this.#active;
      if (await this.#closeBatch([id], keep) && closingActive && next && isPending(next) && this.#armed === null) {
        follow = next;
      }
    });
    return done.then(() => {
      if (follow && claim === this.#focusToken) return this.activate(follow.id);
    });
  }

  closeOthers(keep: RepoSessionId) {
    const close = () => {
      const ids = this.#tabs.filter(tab => tab.id !== keep && this.#exists(tab.id)).map(tab => tab.id);
      return ids.length ? this.#closeBatch(ids, keep) : Promise.resolve(false);
    };
    const pending = this.#pending(keep);
    if (!pending) return this.#serialize(async () => {
      if (this.#exists(keep) && this.#hooks.canSwitch()) await close();
    });
    if (!this.#hooks.canSwitch()) return Promise.resolve();
    const claim = this.#pick(keep);
    return this.#loadPending(pending, claim).then(() => this.#serialize(async () => {
      if (claim !== this.#focusToken || !this.#hooks.canSwitch()) return;
      const real = this.#tabs.find(tab => !isPending(tab) &&
        (tab.repo.path === pending.repo.path || tab.repo.canonicalPath === pending.repo.canonicalPath));
      if (!real || !this.#exists(real.id)) return;
      keep = real.id;
      await close();
    }));
  }

  lose(id: RepoSessionId) {
    return this.close(id);
  }

  removeRestored(path: string) {
    if (this.#hiddenLayout) this.#hiddenLayout = withoutWorktree(this.#hiddenLayout, path);
    return this.#serialize(async () => {
      const removed = this.#tabs.filter(tab => isPending(tab) && (tab.repo.path === path || tab.repo.canonicalPath === path));
      if (removed.length) {
        this.#forget(removed.map(tab => tab.id));
        this.#show();
      }
    });
  }

  receive(notice: RepoNotice) {
    const id = notice.session;
    if (notice.event === "repo-closed") {
      this.#closed.add(id);
      let follow: string | null = null;
      const claim = this.#focusToken;
      const done = this.#serialize(async () => {
        follow = await this.#remove(id);
      });
      return done.then(() => {
        const tab = this.#tabs.find(tab => isPending(tab) && tab.repo.path === follow);
        if (tab && this.#armed === null && claim === this.#focusToken) return this.activate(tab.id);
      });
    }
    if (notice.event === "repo-activate-request") return this.activate(id);
    if (this.#exists(id)) this.#hooks.notice(notice);
    else if (this.#opening && !this.#closed.has(id)) this.#early.set(id, [...this.#early.get(id) ?? [], notice]);
  }

  dispose() {
    this.#disposed = true;
  }
}
