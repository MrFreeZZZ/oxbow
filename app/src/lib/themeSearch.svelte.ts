import type { api, ThemeSearchId } from "./api";
import type { PickerTheme } from "./themePicker";
import { candidateRows } from "./themeImport";

type FirstPage = (rows: PickerTheme[]) => void;
type Transport = Pick<typeof api, "searchThemePackages" | "cancelThemeSearch" | "refreshThemePackage">;

// One search ID per query. Pages and retries share the ID and the raw package cursor.
export class ThemeSearch {
  #api: Transport;
  #timer?: ReturnType<typeof setTimeout>;
  #sequence = 0;
  #request?: ThemeSearchId;
  #query = "";
  #first?: FirstPage;
  rows = $state.raw<PickerTheme[]>([]);
  next = $state<number | null>(null);
  loading = $state(false);
  error = $state<string>();
  failed = $state(0);

  constructor(api: Transport) { this.#api = api; }

  start(sessionId: number, query: string, first?: FirstPage) {
    this.close();
    const id = { sessionId, sequence: ++this.#sequence };
    this.#query = query;
    this.#first = first;
    this.loading = true;
    this.#timer = setTimeout(() => {
      this.#request = id;
      this.loading = false;
      this.next = 0;
      void this.more();
    }, 200);
  }

  close() {
    clearTimeout(this.#timer);
    if (this.#request) {
      void this.#api.cancelThemeSearch(this.#request).catch(() => {});
    }
    this.#request = this.#first = undefined;
    this.rows = [];
    this.error = undefined;
    this.failed = 0;
    this.loading = false;
    this.next = null;
  }

  // A package can be on any page and search may still report its old version.
  async refresh(theme: PickerTheme) {
    const id = this.#request;
    if (!id) return;
    const pkg = await this.#api.refreshThemePackage(id, theme.packageId);
    if (id !== this.#request) return;
    const index = this.rows.findIndex(t => t.packageId === theme.packageId);
    if (index < 0) return;
    const rows = candidateRows([pkg]).sort((a, b) => a.name.localeCompare(b.name, "en"));
    const rest = this.rows.filter(t => t.packageId !== theme.packageId);
    this.rows = [...rest.slice(0, index), ...rows, ...rest.slice(index)];
    return rows.find(t => t.variantId === theme.variantId && t.look === theme.look);
  }

  async more() {
    const id = this.#request;
    const offset = this.next;
    if (!id || offset === null || this.loading) return;
    this.loading = true;
    this.error = undefined;
    try {
      const page = await this.#api.searchThemePackages(this.#query, offset, id);
      if (id !== this.#request) return;
      const variants = new Map(candidateRows(page.packages).map(t => [t.packageId + "/" + t.variantId, t]));
      const rows = page.rows.map(t => variants.get(t.key + "/" + t.variantId)!);
      const first = !this.rows.length;
      this.next = page.nextOffset;
      this.failed += page.failed;
      this.rows = [...this.rows, ...rows];
      if (first && rows.length) {
        const callback = this.#first;
        this.#first = undefined;
        callback?.(rows);
      }
    } catch (error) {
      if (id === this.#request) this.error = String(error);
    } finally {
      if (id === this.#request) this.loading = false;
    }
  }
}
