import { getCurrentWindow } from "@tauri-apps/api/window";
import { ThemePreview, type PreviewSnapshot, type PreviewChoice, type ThemeSlot } from "./themePreview.svelte";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { codeSyntaxWorker } from "./codeSyntaxWorker";
import { createThemeCatalog, prepareTheme, renderKey, type ThemeCatalog, type ThemeEntry } from "./themeCatalog";
import { resolveCodeTheme, sortedCodeThemes, type Look } from "./themes";
import type { CachedTheme } from "./lookCache";

type Catalog = ReturnType<typeof createThemeCatalog>;
type Loaded = Awaited<ReturnType<Catalog["loadTheme"]>>;

export class ThemeStore {
  #missing = new Error("Theme file is missing.");
  #catalog = createThemeCatalog(async (id, revision) => {
    const payload = await api.themePayload(id, revision);
    if (!payload) throw this.#missing;
    return payload;
  });
  #snapshot = $state.raw<ThemeCatalog>();
  #required = $state(0);
  #request = 0;
  #selection = 0;
  #warmup = 0;
  #loads = new Map<string, Promise<Loaded>>();
  #frame?: CachedTheme;
  #active = $state.raw<Loaded>();
  #preview = $state.raw<Loaded>();
  previewSlot = $state<ThemeSlot>();
  catalogError = $state<string>();
  loadError = $state<string>();

  get active() { return this.#preview ?? this.#active; }
  get preview() { return this.#preview; }
  get generation() { return this.#snapshot?.generation ?? -1; }
  get ready() { return this.generation >= this.#required; }

  async start() {
    // Listen first. A newer event can race the initial response in either direction.
    try {
      await listen<number>("themes-changed", ({ payload }) => this.requireGeneration(payload, true));
    } finally {
      await this.refresh();
    }
  }

  requireGeneration(generation: number, event = false) {
    if (generation <= this.generation || generation < this.#required) return;
    if (generation === this.#required && !event && !this.catalogError) return;
    this.#required = generation;
    void this.refresh();
  }

  async refresh() {
    const request = ++this.#request;
    try {
      const snapshot = await api.themeCatalog();
      if (snapshot.generation < this.#required || snapshot.generation < this.generation) return;
      if (this.#catalog.update(snapshot) || this.loadError) {
        this.#snapshot = { ...snapshot };
        this.#loads.clear();
        this.#warmup++;
        if (this.#preview && !this.#currentPreview(this.#preview)) this.showPreview(undefined);
      }
      this.catalogError = undefined;
    } catch (error) {
      if (request === this.#request) this.catalogError = String(error);
    }
  }

  entries() {
    return this.#snapshot?.installed.length ? this.#catalog.entries() : sortedCodeThemes();
  }

  resolve(id: string, fallback: Look) {
    // The catalog's lookup map is plain JS. Track its snapshot as well.
    void this.#snapshot;
    return this.#catalog.resolve(id, fallback);
  }

  #load(entry: ThemeEntry) {
    const key = renderKey(entry);
    let load = this.#loads.get(key);
    if (!load) {
      load = this.#catalog.loadTheme(entry.id, entry.revision);
      if (this.#loads.size >= 4) this.#loads.delete(this.#loads.keys().next().value!);
      this.#loads.set(key, load);
      void load.catch(() => {
        if (this.#loads.get(key) === load) this.#loads.delete(key);
      });
    }
    return load;
  }

  // Keep the worker and the public key on the last working revision if preparation fails.
  #publish({ key, syntax, theme }: Loaded) {
    if (this.#active?.theme === theme && this.#active.key === key) return;
    if (!this.#preview) codeSyntaxWorker.setTheme(syntax ? { key, syntax } : key);
    this.#frame = undefined;
    this.#active = { key, theme, syntax };
  }

  async preparePreview(choice: PreviewChoice, signal: AbortSignal) {
    // Candidate payloads can use this same display path without entering the catalog or startup cache.
    if (choice.revision.startsWith("trial-")) {
      const [entry, payload] = await api.themeImportPayload(choice.id, choice.revision);
      signal.throwIfAborted();
      return prepareTheme({ ...entry, revision: choice.revision }, payload);
    }
    if (choice.id.startsWith("user/") && !this.ready) await this.refresh();
    signal.throwIfAborted();
    const entry = this.resolve(choice.id, "dark");
    if (entry.id !== choice.id || entry.revision !== choice.revision) throw Error("Theme revision unavailable.");
    const loaded = await this.#load(entry);
    signal.throwIfAborted();
    return loaded;
  }

  #currentPreview({ theme, key }: Loaded) {
    return key.split("/")[3]?.startsWith("trial-") || renderKey(this.resolve(theme.id, theme.look)) === key;
  }

  showPreview(loaded: Loaded | undefined) {
    if (loaded === this.#preview || (loaded && !this.#currentPreview(loaded))) return;
    const active = loaded ?? this.#active;
    if (active) codeSyntaxWorker.setTheme(active.syntax ? { key: active.key, syntax: active.syntax } : active.key);
    this.#preview = loaded;
  }

  async select(id: string, fallback: Look, cached?: CachedTheme) {
    const selection = ++this.#selection;
    this.loadError = undefined;
    const entry = this.resolve(id, fallback);
    const external = id.startsWith("user/");
    const base = resolveCodeTheme(id, fallback);
    const fallbackUnlessLoaded = () => {
      if (this.#frame || this.#active?.theme.id !== id) this.#publish({ key: base.id, theme: base });
    };
    if (external && !this.ready && this.catalogError) {
      fallbackUnlessLoaded();
      return;
    }
    // Only the first frame can use a cached palette without a matching worker payload.
    // Once metadata arrives, retire that frame if the package has changed.
    if (this.#frame && (this.#frame.theme.id !== id || this.ready && entry.revision !== this.#frame.revision)) {
      this.#publish({ key: base.id, theme: base });
    }
    if (external && !this.#active) {
      const frame = cached?.theme.id === id && (!this.ready || entry.revision === cached.revision) ? cached : undefined;
      const initial = resolveCodeTheme("", id.endsWith("/light") ? "light" : "dark");
      this.#publish({ key: initial.id, theme: frame?.theme ?? initial });
      this.#frame = frame;
    }
    if (external && !this.ready) return;
    if (entry.source === "builtin") {
      this.#publish({ key: base.id, theme: base });
      return;
    }
    const current = () => selection === this.#selection && this.ready && this.resolve(id, fallback).revision === entry.revision;
    try {
      const loaded = await this.#load(entry);
      if (current()) this.#publish(loaded);
    } catch (error) {
      if (!current()) return;
      this.loadError = String(error);
      if (error === this.#missing) this.#publish({ key: base.id, theme: base });
      else fallbackUnlessLoaded();
    }
  }

  async warmup(id: string) {
    const request = ++this.#warmup;
    const entry = this.resolve(id, "dark");
    if (entry.id !== id) return;
    if (entry.source === "builtin") return codeSyntaxWorker.warmupTheme(id);
    try {
      const { key, syntax } = await this.#catalog.loadTheme(id, entry.revision);
      if (syntax && request === this.#warmup && this.ready) codeSyntaxWorker.warmupTheme({ key, syntax });
    } catch {
      // Speculative reads never change the user's selection.
    }
  }

  async cachedThemes(ids: string[]): Promise<CachedTheme[]> {
    const selected = new Set(ids);
    const items = await Promise.all([...selected].map(async id => {
      const entry = this.resolve(id, "dark");
      if (entry.source === "builtin") return;
      try {
        const { theme } = await this.#load(entry);
        return { theme, revision: entry.revision };
      } catch {
        return;
      }
    }));
    return items.filter(item => item !== undefined);
  }
}

export const themeStore = new ThemeStore();
void themeStore.start().catch(() => {});

export const themePreview = new ThemePreview(api, themeStore, () => getCurrentWindow().label);
void listen<PreviewSnapshot>("theme-preview-changed", ({ payload }) => themePreview.receive(payload))
  .then(() => api.themePreviewState()).then(snapshot => themePreview.receive(snapshot)).catch(() => {});
