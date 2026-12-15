import type { api } from "./api";
import type { ThemeStore } from "./themeStore.svelte";
import type { THEME_SLOTS } from "./lookCache";

export type ThemeSlot = typeof THEME_SLOTS[number];
export type PreviewChoice = { id: string; revision: string };
type Session = {
  sessionId: number;
  owner: string;
  slot: ThemeSlot;
  baseRevision: number;
  sequence: number;
  pending: boolean;
  prepared: PreviewChoice | null;
};
export type PreviewSnapshot = { version: number; session: Session | null };

type Transport = Pick<typeof api, "beginThemePreview" | "previewTheme" | "acceptTheme" | "cancelThemePreview">;
type Inspect = (sessionId: number, sequence: number, signal: AbortSignal) => Promise<PreviewChoice>;
type Request = {
  inspect?: Inspect;
  sessionId: number;
  sequence: number;
  choice: PreviewChoice;
  reserved: Promise<boolean>;
  ready?: Promise<boolean>;
  abort: AbortController;
};

// Each webview follows the same versioned snapshots. Only the owner schedules work.
export class ThemePreview {
  #api: Transport;
  #store: ThemeStore;
  #label: () => string;
  #version = -1;
  #sequence = 0;
  #request?: Request;
  #timer?: ReturnType<typeof setTimeout>;
  #display?: AbortController;
  #saving = false;
  session = $state.raw<Session | null>(null);
  loading = $state(false);
  accepting = $state(false);
  error = $state<string>();

  constructor(api: Transport, store: ThemeStore, label: () => string) {
    this.#api = api;
    this.#store = store;
    this.#label = label;
  }

  get owner() { return this.session?.owner === this.#label(); }

  receive({ version, session }: PreviewSnapshot) {
    if (version <= this.#version) return;
    this.#version = version;
    const previous = this.session;
    if (previous?.sessionId !== session?.sessionId || (session && session.sequence > this.#sequence)) {
      this.#stop();
      this.#sequence = session?.sequence ?? 0;
      this.accepting = this.#saving = false;
      this.error = undefined;
    }
    this.session = session;
    // The next reservation leaves the last prepared theme visible, even in a
    // window still loading it. A skipped event may have changed its revision.
    if (session?.pending && session.prepared && previous?.sessionId === session.sessionId
      && previous.prepared?.id === session.prepared.id && previous.prepared.revision === session.prepared.revision) return;
    this.#display?.abort();
    this.#store.previewSlot = session?.slot;
    if (!session?.prepared) {
      this.#store.showPreview(undefined);
      return;
    }
    // A reply from an earlier highlight can overtake our reservation.
    if (this.owner && (session.sequence < this.#sequence || session.sequence === this.#request?.sequence)) return;
    const display = this.#display = new AbortController();
    void this.#store.preparePreview(session.prepared, display.signal).then(loaded => {
      if (!display.signal.aborted) this.#store.showPreview(loaded);
    }).catch(error => {
      if (display.signal.aborted) return;
      this.#store.showPreview(undefined);
      this.error = String(error);
    });
  }

  async begin(slot: ThemeSlot) {
    const snapshot = await this.#api.beginThemePreview(slot);
    this.receive(snapshot);
    return this.owner && this.session?.sessionId === snapshot.session?.sessionId;
  }

  #stop() {
    clearTimeout(this.#timer);
    this.#request?.abort.abort();
    this.#request = undefined;
    this.loading = false;
  }

  highlight(choice: PreviewChoice | null, inspect?: Inspect) {
    if (!this.session || !this.owner || this.accepting) return;
    this.#stop();
    this.#display?.abort();
    this.error = undefined;
    const { sessionId } = this.session;
    const sequence = ++this.#sequence;
    const reserved = this.#api.previewTheme(sessionId, sequence, null, !!choice).then(snapshot => {
      this.receive(snapshot);
      return true;
    }).catch(error => {
      if (this.session?.sessionId === sessionId && this.#sequence === sequence) this.error = String(error);
      return false;
    });
    if (!choice) return;
    const request = this.#request = { sessionId, sequence, choice, inspect, reserved, abort: new AbortController() };
    this.#timer = setTimeout(() => void this.#prepare(request), 200);
  }

  #prepare(request: Request) {
    return request.ready ??= this.#load(request);
  }

  async #load(request: Request) {
    const { sessionId, sequence, abort } = request;
    this.loading = true;
    try {
      if (!await request.reserved || abort.signal.aborted) return false;
      const choice = request.inspect ? await request.inspect(sessionId, sequence, abort.signal) : request.choice;
      if (abort.signal.aborted) return false;
      const loaded = await this.#store.preparePreview(choice, abort.signal);
      if (abort.signal.aborted) return false;
      // The worker can reject a palette. Do not announce or save it until it renders.
      this.#store.showPreview(loaded);
      this.receive(await this.#api.previewTheme(sessionId, sequence, choice));
      return !abort.signal.aborted;
    } catch (error) {
      if (!abort.signal.aborted) {
        this.error = String(error);
        this.#store.showPreview(undefined);
        // Drop the previous preview on failure, unless the selection already moved on.
        await this.#api.previewTheme(sessionId, sequence, null).then(state => this.receive(state)).catch(() => {});
      }
      return false;
    } finally {
      if (!abort.signal.aborted) this.loading = false;
    }
  }

  async ready() {
    if (!this.#request) return false;
    clearTimeout(this.#timer);
    return this.#prepare(this.#request);
  }

  async accept(install?: (sessionId: number, sequence: number) => Promise<void>) {
    if (this.accepting || !this.#request) return false;
    if (this.#request.inspect && (!install || this.error)) return false;
    if (this.error) this.highlight(this.#request.choice);
    const request = this.#request;
    clearTimeout(this.#timer);
    this.accepting = true;
    try {
      if (!await this.#prepare(request) || request.abort.signal.aborted) return false;
      this.#saving = true;
      if (install) {
        await install(request.sessionId, request.sequence);
        // IPC can beat the session-ended broadcast. The approved revision is single-use.
        if (this.#request === request) this.#stop();
      } else await this.#api.acceptTheme(request.sessionId, request.sequence);
      return true;
    } catch (error) {
      if (!request.abort.signal.aborted) {
        this.error = String(error);
        this.#store.showPreview(undefined);
      }
      return false;
    } finally {
      if (this.#request === request) this.accepting = this.#saving = false;
    }
  }

  async cancel() {
    if (!this.owner || !this.session || this.#saving) return;
    this.#stop();
    this.#display?.abort();
    this.#store.showPreview(undefined);
    const { sessionId } = this.session;
    const sequence = this.#sequence++;
    this.accepting = false;
    try {
      this.receive(await this.#api.cancelThemePreview(sessionId, sequence));
    } catch (error) {
      if (this.session?.sessionId === sessionId) this.error = String(error);
    }
  }
}
