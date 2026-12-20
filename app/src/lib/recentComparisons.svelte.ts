import { listen } from "@tauri-apps/api/event";
import type { api } from "./api";
import type { ComparisonQuery } from "./customComparison";
import type { ComparisonHistory } from "./types";

type Backend = Pick<typeof api, "recentComparisons" | "rememberComparison" | "removeRecentComparison" | "clearRecentComparisons">;
type Opened = { path: string; revision: number; request: number };

/** One instance per tab. Rust orders updates from every window and owns the saved list. */
export class RecentComparisons {
  items = $state.raw<ComparisonQuery[]>([]);
  error = $state<string | null>(null);
  #opened: Opened | null = null;
  #api: Backend;

  constructor(backend: Backend) {
    this.#api = backend;
  }

  open(path?: string | null) {
    this.items = [];
    this.error = null;
    this.#opened = null;
    if (!path) return () => {};
    const opened = this.#opened = { path, revision: -1, request: 0 };
    const reload = () => {
      if (this.#opened === opened) void this.#run(opened, () => this.#api.recentComparisons(path));
    };
    // Subscribe before reading so a change during startup cannot slip through.
    const stop = listen<string>("recent-comparisons-changed", ({ payload }) => {
      if (payload === path) reload();
    }).catch(() => undefined);
    void stop.then(reload);
    return () => {
      if (this.#opened === opened) this.#opened = null;
      void stop.then(unlisten => unlisten?.());
    };
  }

  async remember(query: ComparisonQuery) {
    const opened = this.#opened;
    if (opened) await this.#run(opened, () => this.#api.rememberComparison(opened.path, query));
  }

  async remove(query: ComparisonQuery): Promise<boolean> {
    const opened = this.#opened;
    return opened ? this.#run(opened, () => this.#api.removeRecentComparison(opened.path, query)) : false;
  }

  async clear(): Promise<boolean> {
    const opened = this.#opened;
    return opened ? this.#run(opened, () => this.#api.clearRecentComparisons(opened.path)) : false;
  }

  async #run(opened: Opened, load: () => Promise<ComparisonHistory>) {
    const request = ++opened.request;
    try {
      const result = await load();
      if (opened !== this.#opened || result.revision < opened.revision) return false;
      opened.revision = result.revision;
      this.items = result.items;
      if (request === opened.request) this.error = null;
      return true;
    } catch (err) {
      if (opened === this.#opened && request === opened.request) this.error = String(err);
      return false;
    }
  }
}
