import type { CardTarget } from "./menu";
import type { FavoriteDisplay } from "./detail";
import type { api } from "../api";
import type { FavoriteChange, FavoriteEntry, FavoriteKey, FavoriteSnapshot, HistoryRow, RefInfo } from "../types";
import { FavoriteReads, type FavoriteBackend, type GitSnapshot } from "./git.svelte";
import { FavoriteDrafts } from "./drafts.ts";
import { branchKey, commitKey, favoriteIndex, keyOf } from "./model.ts";

type Backend = Pick<typeof api, "favorites" | "changeFavorite"> & FavoriteBackend;
type Opened = {
  read: number;
  queue: Promise<void>;
  writing: boolean;
  notified: Map<string, number>;
  external: number;
  git: number;
  head?: string;
  links?: string;
  refreshing?: number;
  refreshed?: number;
};

const conflict = "favorites_conflict";

/** Storage belongs to the clone. Requests, speculative stars and editors belong to one open tab. */
export class FavoritesState {
  snapshot = $state.raw<FavoriteSnapshot | null>(null);
  error = $state<string | null>(null);
  readonly drafts = new FavoriteDrafts();
  #refs = $state.raw<readonly RefInfo[] | null>(null);
  #pending = $state.raw<FavoriteChange[]>([]);
  #opened: Opened | null = null;
  #format = $state<"sha1" | "sha256" | null>(null);
  #rows = $state.raw<ReadonlyMap<string, HistoryRow>>(new Map());
  #excluded = $state.raw<ReadonlySet<string>>(new Set());
  #branches = $derived.by(() => {
    const tips = new Map<string, string>();
    for (const ref of this.#refs ?? []) {
      const key = branchKey(ref);
      if (key && !(ref.kind === "remote" && ref.name === ref.remote + "/HEAD")) tips.set(key.ref, ref.target);
    }
    return tips;
  });
  form = $state.raw<{ id?: string; viaRef?: string; target?: CardTarget; relink?: FavoriteEntry; version: number } | null>(null);
  get gitVersion() { return this.#opened?.git ?? -1; }
  #api: Backend;

  readonly displays = new Map<string, FavoriteDisplay>();
  readonly git: FavoriteReads;

  constructor(backend: Backend) {
    this.#api = backend;
    this.git = new FavoriteReads(backend);
  }

  status = $state<"loading" | "ready" | "error">("loading");
  get refsReady() { return this.#refs !== null; }
  get session(): object | null { return this.#opened; }
  get revision() { return this.snapshot?.revision; }
  get preferences() {
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      const change = this.#pending[i];
      if (change.kind === "setPreferences") return change.preferences;
    }
    return this.snapshot?.preferences;
  }

  #visible = $derived.by(() => {
    const entries = this.snapshot?.entries ?? [];
    const hidden = new Set(this.#pending.flatMap(c => c.kind === "remove" ? [c.id] : []));
    return hidden.size ? entries.filter(e => !hidden.has(e.id)) : entries;
  });
  #adding = $derived(this.#pending.flatMap(c =>
    c.kind === "add" && !this.index.entryFor(c.target.key) ? [c.target.key] : []));
  index = $derived(favoriteIndex(this.#visible, this.#refs));

  get count() {
    return this.status === "ready" ? this.#visible.length + this.#adding.length : null;
  }

  entry(id: string) { return this.snapshot?.entries.find(e => e.id === id); }

  // Only the stored entry may be sent back by Restore Draft, never the decorated list row.
  editNote(id: string, mode: "form" | "card", viaRef?: string) {
    const entry = this.entry(id);
    if (!entry) return;
    this.drafts.edit(entry, mode);
    if (mode === "form") this.form = { id, viaRef, target: entry, version: this.gitVersion };
  }

  // Tracking changes alone never remove the guard. A relink moves the editor to the new binding.
  inheritedRef(entry: FavoriteEntry) {
    const form = this.form;
    if (form?.id === entry.id && form.target && keyOf(form.target.key) === keyOf(entry.key)) return form.viaRef;
  }

  starred(key: FavoriteKey) {
    if (this.status !== "ready") return null;
    return !!this.index.entryFor(key) || this.#adding.some(k => this.sameStar(k, key));
  }

  sameStar(a: FavoriteKey, b: FavoriteKey) {
    return keyOf(a) === keyOf(b) || (a.kind === "branch" && b.kind === "branch" && this.index.linkedRef(a.ref) === b.ref);
  }

  validOid(oid: string) {
    const row = this.#rows.get(oid);
    return !!this.#format && !row?.worktree && !row?.labels.some(l => l.kind === "stash") &&
      !this.#excluded.has(oid) && commitKey(oid, this.#format)?.oid === oid;
  }

  validBranch(ref: string, tip = this.#branches.get(ref)) {
    return !!tip && this.validOid(tip) && this.#branches.get(ref) === tip;
  }

  validTarget({ key, sourceOid }: CardTarget) {
    if (sourceOid !== undefined && (key.kind !== "file" || !this.validOid(sourceOid))) return false;
    if (key.kind === "commit") return this.validOid(key.oid);
    if (key.kind === "branch") return this.validBranch(key.ref);
    return !key.path.includes("\0") && !key.path.split("/").some(part => !part || part === "." || part === "..");
  }

  open() {
    this.dispose();
    this.#opened = { read: 0, queue: Promise.resolve(), writing: false, notified: new Map(), external: 0, git: 0 };
    return this.reload();
  }

  dispose() {
    this.#opened = null;
    this.#refs = null;
    this.#format = null;
    this.#rows = new Map();
    this.#excluded = new Set();
    this.form = null;
    this.error = null;
    this.status = "loading";
    this.snapshot = null;
    this.#pending = [];
    this.displays.clear();
    this.git.dispose();
    this.drafts.clear();
  }

  changed(key: string, revision: number) {
    const tab = this.#opened;
    if (!tab || (this.snapshot && this.snapshot.repositoryKey !== key)) return;
    if (revision <= Math.max(this.revision ?? -1, tab.notified.get(key) ?? -1)) return;
    // The first read supplies the common directory. Keep concurrent events until then.
    tab.notified.set(key, revision);
    if (this.snapshot && !tab.writing) void this.reload();
  }

  async reload(): Promise<void> {
    const tab = this.#opened;
    if (!tab) return;
    // A broadcast can precede the writer’s reply. Only the reply identifies our own relink.
    if (tab.writing) await tab.queue;
    if (tab === this.#opened) await this.#read(tab);
  }

  async #read(tab: Opened, minimum = -1): Promise<void> {
    const read = ++tab.read;
    if (this.status === "error") this.status = "loading";
    this.error = null;
    try {
      const next = await this.#api.favorites();
      if (this.#opened !== tab || tab.read !== read) return;
      if (this.snapshot && this.snapshot.repositoryKey !== next.repositoryKey) throw conflict;
      if (next.revision < minimum) throw "Favorites changed. Try again.";
      const announced = tab.notified.get(next.repositoryKey) ?? -1;
      if (announced > next.revision) return this.#read(tab, announced);
      tab.notified.clear();
      if (!this.snapshot || next.revision > this.snapshot.revision) {
        tab.external++;
        this.#publish(next);
      }
      this.status = "ready";
      this.#refreshLinks();
    } catch (error) {
      if (this.#opened === tab && tab.read === read) {
        this.error = String(error);
        this.status = "error";
      }
    }
  }

  #publish(next: FavoriteSnapshot, change?: FavoriteChange) {
    const previous = this.snapshot;
    this.snapshot = next;
    this.error = null;
    // Storage validated this against the clone, including an unborn HEAD with no refs.
    if (!this.#format) {
      const key = next.entries.find(e => e.key.kind === "commit")?.key;
      if (key?.kind === "commit") this.#format = key.oid.length === 64 ? "sha256" : "sha1";
    }
    this.drafts.sync(next.entries, change, previous?.entries);
    // A clean form outlives removal. Recreate its editor if Undo brings the same ID back.
    const editing = this.form?.id;
    if (editing && !this.drafts.get(editing)) {
      const entry = this.entry(editing);
      if (entry) this.drafts.edit(entry, "form");
    }
    this.git.snapshot(next);
  }

  /** Only History supplies tracking. A failed reopen or stale read can't revoke a saved link. */
  history(history: GitSnapshot | null, current: boolean, rows?: ReadonlyMap<string, HistoryRow>) {
    const tab = this.#opened;
    if (!tab) return;
    const complete = history && current && !history.problems.some(p => p.part === "tracking");
    const refs = complete ? history.refs : null;
    // A stash and the synthetic working row must never supply a commit or a file source.
    this.#rows = rows ?? new Map(history?.rows?.map(row => [row.id, row]));
    this.#excluded = new Set(history?.stashes?.map(s => s.id));
    const oid = history?.head.commit ?? history?.refs.find(r => r.kind === "local" || r.kind === "remote" || r.kind === "tag")?.target;
    if (oid) this.#format = oid.length === 64 ? "sha256" : oid.length === 40 ? "sha1" : null;
    // A quiet read suspends aliases. Only an observed change invalidates a write in flight.
    const head = history ? JSON.stringify(history.head) : tab.head;
    const links = refs ? JSON.stringify(refs.map(r =>
      [r.kind, r.name, r.target, r.remote, r.upstreamRef, r.tracking?.remote, r.tracking?.branch, r.tracking?.gone])) : tab.links;
    if (head !== tab.head || links !== tab.links) tab.git++;
    tab.head = head;
    tab.links = links;
    this.#refs = refs;
    this.git.history(history, !!complete, tab.git);
    this.#refreshLinks();
  }

  #refreshLinks() {
    const tab = this.#opened;
    if (!tab || !this.refsReady || this.status !== "ready" || tab.git === tab.refreshed || tab.git === tab.refreshing ||
        !this.snapshot?.entries.some(e => e.key.kind === "branch")) return;
    const git = tab.refreshing = tab.git;
    // Leave failed reads eligible for retry, even if the refs haven't changed.
    void this.apply({ kind: "refreshLinks" }).catch(() => {}).finally(() => {
      if (tab.refreshing === git) tab.refreshing = undefined;
    });
  }

  async apply(change: FavoriteChange, confirmedRevision?: number): Promise<FavoriteSnapshot> {
    const tab = this.#opened;
    if (!tab || this.status !== "ready") throw conflict;
    const { external, git } = tab;
    const gitBound = change.kind === "refreshLinks" || change.kind === "add" || change.kind === "relink";
    const optimistic = change.kind === "add" || change.kind === "remove" || change.kind === "setPreferences";
    if (optimistic) this.#pending = [...this.#pending, change];
    const write = tab.queue.then(async () => {
      const before = this.snapshot;
      const branchRemoval = change.kind === "remove" && this.entry(change.id)?.key.kind === "branch";
      if (tab !== this.#opened || !before || this.status !== "ready" ||
          ((branchRemoval || change.kind === "refreshLinks") && !this.refsReady) ||
          (change.kind !== "refreshLinks" && tab.external !== external) ||
          (confirmedRevision !== undefined && before.revision !== confirmedRevision) ||
          ((gitBound || branchRemoval) && git !== tab.git)) throw conflict;
      tab.writing = true;
      tab.read++;
      try {
        const next = await this.#api.changeFavorite({ repositoryKey: before.repositoryKey, expectedRevision: before.revision, change });
        if (tab !== this.#opened || next.repositoryKey !== before.repositoryKey) throw conflict;
        if (gitBound && git !== tab.git) throw conflict;
        if (change.kind === "refreshLinks") tab.refreshed = git;
        if (next.revision < (this.revision ?? -1)) throw conflict;
        this.#publish(next, change);
        return next;
      } catch (error) {
        if (tab === this.#opened && String(error) === conflict) await this.#read(tab);
        throw error;
      } finally {
        tab.writing = false;
        if (tab === this.#opened && (tab.notified.get(before.repositoryKey) ?? -1) > (this.revision ?? -1)) void this.reload();
      }
    });
    tab.queue = write.then(() => {}, () => {});
    try { return await write; }
    finally {
      if (optimistic && this.#opened === tab) this.#pending = this.#pending.filter(c => c !== change);
    }
  }
}
