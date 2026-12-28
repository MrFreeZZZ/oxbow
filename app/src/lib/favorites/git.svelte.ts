import type { api } from "../api";
import type { FavoriteEntry, FavoriteFact, FavoriteFileBranch, FavoritePage, FavoriteSnapshot, FileHistory, History } from "../types";
import { WORKTREE_ID } from "../types.ts";
import { ReadLane } from "../reads.ts";
import { branchKey, keyOf } from "./model.ts";

export type FavoriteBackend = Pick<typeof api, "favoriteFacts" | "favoriteBranchCommits" | "favoriteFileBranch" | "fileHistory" | "stopReads">;
export type GitSnapshot = Pick<History, "head" | "refs" | "problems"> &
  Partial<Pick<History, "rows" | "stashes" | "shallow" | "shallowStamp" | "key">>;

const batchSize = 256;

/** The list is lazy. Selection owns the detail lanes, never History's lanes. */
export class FavoriteReads {
  facts = $state.raw<ReadonlyMap<string, FavoriteFact>>(new Map());
  progress = $state.raw({ done: 0, total: 0 });
  recent = $state.raw<FavoritePage | null>(null);
  fileHistory = $state.raw<FileHistory | null>(null);
  alternative = $state.raw<FavoriteFileBranch | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);
  selected = $state<string | null>(null);
  inHead = $state<boolean | null>(null);

  #api: FavoriteBackend;
  #facts = this.#lane("favorites-facts");
  #branch = this.#lane("favorites-branch");
  #file = this.#lane("favorites-file");
  #lookup = this.#lane("favorites-lookup");
  readonly diff = this.#lane("favorites-diff");
  #snapshot: FavoriteSnapshot | null = null;
  #history: GitSnapshot | null = null;
  #visible = false;
  #current = false;
  #version = -1;
  #boundary: string | null = null;
  #menu?: () => void;
  #cache = new Map<string, FavoriteFact>();
  #ancestry = new Map<string, boolean>();
  #detail?: string;
  #selectionVersion = 0;
  #collapsed = $state(false);

  get selectionVersion() { return this.#selectionVersion; }

  constructor(backend: FavoriteBackend) { this.#api = backend; }

  #lane(name: string) { return new ReadLane(() => this.#api.stopReads([name])); }

  watchMenu(close: () => void) {
    this.#menu = close;
    return () => { if (this.#menu === close) this.#menu = undefined; };
  }

  #resetDetail() {
    this.#selectionVersion++;
    this.inHead = null;
    this.#menu?.();
    this.#menu = undefined;
    this.#detail = undefined;
    if (this.recent?.next && !this.#collapsed) this.#branch.release();
    else this.#branch.cancel();
    this.#collapsed = false;
    this.#file.cancel();
    this.#lookup.cancel();
    this.diff.cancel();
    this.recent = this.fileHistory = this.alternative = null;
    this.error = null;
    this.loading = false;
  }

  // Loose objects may arrive or be pruned without moving any history root.
  #forgetUnreachable() {
    this.#facts.cancel();
    for (const [key, fact] of this.#cache) {
      if (fact.key.kind === "commit" && (fact.status === "missing" || fact.status === "outsideHistory"))
        this.#cache.delete(key);
    }
  }

  invalidateObjects() {
    this.#forgetUnreachable();
    // Wait for the reload's confirmed snapshot, even if its refs are unchanged.
    this.#current = false;
  }

  hide() {
    this.#visible = false;
    this.#forgetUnreachable();
    this.#resetDetail();
  }

  dispose() {
    this.hide();
    this.#snapshot = this.#history = null;
    this.#current = false;
    this.#version = -1;
    this.#boundary = null;
    this.selected = null;
    this.#cache.clear();
    this.#ancestry.clear();
    this.facts = new Map();
    this.progress = { done: 0, total: 0 };
  }

  show(id: string | null) {
    if (this.#visible && this.selected === id) return;
    this.#visible = true;
    this.selected = id;
    this.#resetDetail();
    this.#load();
  }

  retry() {
    this.#cache.clear();
    this.#ancestry.clear();
    this.#resetDetail();
    this.#load();
  }

  snapshot(next: FavoriteSnapshot) {
    const previous = this.#snapshot;
    this.#snapshot = next;
    if (previous && previous.preferences.sort === next.preferences.sort &&
        previous.entries.length === next.entries.length && previous.entries.every((e, i) =>
          e.id === next.entries[i].id && keyOf(e.key) === keyOf(next.entries[i].key))) return;
    if (this.#cache.size) {
      const keys = new Set(next.entries.map(e => keyOf(e.key)));
      for (const key of this.#cache.keys()) if (!keys.has(key)) this.#cache.delete(key);
    }
    const chosen = next.entries.find(e => e.id === this.selected);
    const old = previous?.entries.find(e => e.id === this.selected);
    if (old && (!chosen || keyOf(chosen.key) !== keyOf(old.key))) this.#resetDetail();
    if (!chosen) this.selected = null;
    this.#load();
  }

  history(history: GitSnapshot | null, current: boolean, version: number) {
    // Boundary changes affect every HEAD, including cached answers for branches we left.
    const boundary = !history ? this.#boundary : history.shallow ? history.shallowStamp ?? history.key ?? "shallow" : null;
    const moved = boundary !== this.#boundary;
    this.#boundary = boundary;
    const changed = version !== this.#version;
    const wasCurrent = this.#current;
    const sameTree = history && history.head.commit === this.#history?.head.commit;
    this.#history = history;
    this.#current = current;
    this.#version = version;
    if (moved) {
      this.#cache.clear();
      this.#ancestry.clear();
    } else if (!changed && wasCurrent === current) {
      return;
    } else if (changed) {
      // Only a file at the same HEAD is independent of every other root.
      for (const [key, fact] of this.#cache) {
        if (!sameTree || fact.key.kind !== "file") this.#cache.delete(key);
      }
    }
    this.#resetDetail();
    this.#load();
  }

  #load() {
    this.#facts.cancel();
    const entries = this.#snapshot?.entries ?? [];
    const history = this.#history;
    if (!this.#visible || !history || !this.#current) {
      this.facts = this.#visible ? new Map(entries.map(({ id, key }) => [id, { key, status: "unknown" }])) : new Map();
      this.progress = { done: 0, total: entries.length };
      return;
    }
    const head = history.head.commit;
    const dates = this.#snapshot?.preferences.sort === "commitDate";
    const branches = new Map(history.refs.flatMap(r => {
      const key = branchKey(r);
      return key ? [[key.ref, r] as const] : [];
    }));
    const rows = new Map<string, FavoriteFact>();
    const pending: FavoriteEntry[] = [];
    const loaded = new Set<string>();
    for (const e of entries) if (e.key.kind === "commit" && !this.#cache.has(keyOf(e.key))) loaded.add(e.key.oid);
    if (loaded.size) {
      const stashes = new Set(history.stashes?.map(s => s.id));
      for (const row of history.rows ?? []) {
        if (!loaded.has(row.id) || row.worktree || row.id === WORKTREE_ID || stashes.has(row.id) ||
            row.labels.some(l => l.kind === "stash")) continue;
        const key = { kind: "commit", oid: row.id } as const;
        this.#cache.set(keyOf(key), { key, status: "available", oid: row.id, author: row.authorName,
          label: row.summary, commitTime: row.time });
      }
    }
    let selectedOid: string | undefined;
    for (const e of entries) {
      const key = e.key;
      let fact = this.#cache.get(keyOf(key));
      if (key.kind === "commit" && this.selected === e.id) {
        const answer = fact?.status === "missing" ? undefined : this.#ancestry.get(`${key.oid}:${head}`);
        this.inHead = answer ?? null;
        if (answer !== undefined) {
          if (fact) fact = { ...fact, inHead: answer };
        } else if (head && fact?.status !== "missing") {
          // A double-click can open History while the separate ancestry answer is pending.
          if (fact) rows.set(e.id, fact);
          selectedOid = key.oid;
          pending.unshift(e);
          continue;
        }
      }
      if (!fact || (key.kind === "file" && dates && fact.status === "available" && fact.commitTime == null)) pending.push(e);
      else rows.set(e.id, fact);
    }

    const publish = () => {
      this.facts = new Map(rows);
      this.progress = { done: rows.size, total: entries.length };
      if (this.selected) this.#loadDetail(rows.get(this.selected), head);
    };
    publish();
    const read = (offset: number) => {
      const batch = pending.slice(offset, offset + batchSize);
      if (!batch.length) return;
      const selected = offset === 0 ? selectedOid : undefined;
      const complete = (result: FavoriteFact[]) => {
        const received = new Map(result.map(f => [keyOf(f.key), f]));
        for (const { id, key } of batch) {
          const name = keyOf(key);
          const value = received.get(name);
          const fact: FavoriteFact = value ? { ...value } : { key, status: "unknown" };
          if (key.kind === "branch") {
            const ref = branches.get(key.ref);
            if ((fact.status === "missing" && ref) || (fact.status === "available" && (!ref || ref.target !== fact.oid))) {
              rows.set(id, { key, status: "unknown" });
              continue;
            }
            if (ref?.upstreamRef) fact.upstream = ref.upstreamRef.replace(/^refs\/(heads|remotes)\//, "");
          }
          if (key.kind === "commit" && fact.status === "missing") {
            // A GC can drop an object without moving any branch or tag.
            for (const pair of this.#ancestry.keys()) {
              if (pair.startsWith(key.oid + ":")) this.#ancestry.delete(pair);
            }
          }
          if (id === this.selected && key.kind === "commit") {
            if (selected && fact.status !== "missing" && fact.inHead != null) {
              if (this.#ancestry.size >= 256) this.#ancestry.clear();
              this.#ancestry.set(`${selected}:${head}`, fact.inHead);
            }
            this.inHead = fact.status === "missing" ? null : fact.inHead ?? this.inHead;
            fact.inHead = this.inHead;
          }
          if (fact.status !== "unknown") {
            const { inHead, ...cached } = fact;
            this.#cache.set(name, cached);
          }
          rows.set(id, fact);
        }
        publish();
        read(offset + batch.length);
      };
      // ReadLane drops superseded replies. A still-current "stopped" must settle as unknown too.
      void this.#facts.run(() => this.#api.favoriteFacts({
        keys: batch.map(e => e.key), head, includeFileDates: dates, selectedOid: selected, lane: "favorites-facts",
      }), complete, () => complete([]));
    };
    read(0);
  }

  #failed = (error: unknown) => {
    this.loading = false;
    if (String(error) !== "stopped") this.error = String(error);
  };

  #loadDetail(fact: FavoriteFact | undefined, head: string | null) {
    if (!fact || fact.status === "unknown" || fact.key.kind === "commit") return;
    const detail = JSON.stringify([fact.key, fact.status, fact.oid, head]);
    if (detail === this.#detail) return;
    this.#resetDetail();
    this.#detail = detail;
    if (fact.key.kind === "branch") {
      this.more();
      return;
    }
    const { path } = fact.key;
    if (fact.status === "missing") {
      this.loading = true;
      void this.#lookup.run(() => this.#api.favoriteFileBranch({ path, lane: "favorites-lookup" }),
        branch => { this.alternative = branch; this.loading = false; }, this.#failed);
    } else if (head) {
      this.loading = true;
      void this.#file.run(() => this.#api.fileHistory(path, head, "favorites-file"),
        history => { this.fileHistory = history; this.loading = false; }, this.#failed);
    }
  }

  collapse(limit: number) {
    if (!this.recent || (!this.recent.next && this.recent.items.length <= 25)) return;
    this.#branch.release();
    this.#collapsed = true;
    this.loading = false;
    this.error = null;
    this.recent = { items: this.recent.items.slice(0, limit), next: null };
  }

  get moreRecent() { return this.#collapsed || !!this.recent?.next; }

  more() {
    const fact = this.selected && this.facts.get(this.selected);
    if (!fact || fact.key.kind !== "branch" || fact.status !== "available" || !fact.oid || this.loading ||
        (this.recent && !this.moreRecent)) return;
    const tip = fact.oid;
    const cursor = this.#collapsed ? null : this.recent?.next ?? null;
    this.loading = true;
    this.error = null;
    void this.#branch.run(() => this.#api.favoriteBranchCommits({ tip, cursor, limit: 25, lane: "favorites-branch" }),
      page => {
        this.loading = false;
        this.#collapsed = false;
        this.recent = cursor && this.recent ? { items: [...this.recent.items, ...page.items], next: page.next } : page;
      }, this.#failed);
  }

  async beforeCheckout(): Promise<FavoriteFileBranch | null> {
    const fact = this.selected && this.facts.get(this.selected);
    const previous = this.alternative;
    if (!previous || !fact || fact.key.kind !== "file" || fact.status !== "missing" || this.loading) return null;
    const key = fact.key;
    const head = this.#history?.head.commit ?? null;
    let verified: FavoriteFileBranch | null = null;
    this.loading = true;
    await this.#lookup.run(async () => {
      const lane = "favorites-lookup";
      const [file, ref] = await this.#api.favoriteFacts({
        keys: [key, { kind: "branch", ref: previous.ref }], head, includeFileDates: false, lane,
      });
      if (file?.status !== "missing" || ref?.status !== "available" || ref.oid !== previous.tip) return null;
      return previous;
    }, branch => {
      this.loading = false;
      this.alternative = branch;
      verified = branch;
    }, this.#failed);
    return verified && this.alternative === verified ? verified : null;
  }
}
