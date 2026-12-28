import type { api } from "./api";
import type { CompareCandidate, CompareCandidatesPage } from "./types";
import { SIDEBAR_INITIAL_LIMIT as first } from "./sidebarLists.ts";

type Client = Pick<typeof api, "compareCandidatesPage" | "compareCandidatesTotal" | "stopReads">;
const size = 25;
let sequence = 0;

function startOf(index: number) {
  return index < first ? 0 : first + Math.floor((index - first) / size) * size;
}

/** Keep only the first page and a few recent ranges. Closing a picker also ends its count. */
export function candidatePages(
  client: Client, query: string, selectedId: string | null, changed: () => void, failed: (error: unknown) => void,
  { count = true } = {},
) {
  const lane = "comparison-picker-" + ++sequence;
  const pages = new Map<number, Pick<CompareCandidatesPage, "items" | "next">>();
  const pending = new Map<number, Promise<void>>();
  let closed = false;
  let total: number | null = null;
  let directId: string | null = null;
  let selected: CompareCandidate | null = null;
  let selectedAt = Infinity;

  function close() {
    if (closed) return;
    closed = true;
    pages.clear();
    void client.stopReads([lane]).catch(() => {});
  }

  function fail(error: unknown) {
    if (closed) return;
    close();
    failed(error);
  }

  async function fetchPage(start: number) {
    const next = start ? pages.get(startOf(start - 1))?.next : null;
    const page = await client.compareCandidatesPage({
      query, lane, limit: start ? size : first,
      ...(!start ? { selectedId: selectedId ?? undefined } : next ? { cursor: next }
        : { cursor: pages.get(0)!.next!, offset: start }),
    });
    if (closed) {
      // The first IPC request may have started after the close reached the backend.
      if (!start) void client.stopReads([lane]).catch(() => {});
      return;
    }
    if (!start) {
      directId = page.directId;
      selected = page.selected;
      if (count && page.total === null) {
        void client.compareCandidatesTotal(lane, page.searchId).then(count => {
          if (closed) return;
          total = count;
          changed();
        }).catch(fail);
      }
    }
    total = page.total ?? total;
    const index = page.items.findIndex(r => r.id.toLowerCase() === selectedId?.toLowerCase());
    if (index >= 0) selectedAt = start + index;
    pages.set(start, { items: page.items, next: page.next });
    if (pages.size > 9) {
      const oldest = [...pages.keys()].find(i => i !== 0)!;
      pages.delete(oldest);
    }
    changed();
  }

  function load(index: number): Promise<void> {
    const start = startOf(index);
    if (closed || index < 0 || index >= (total ?? Infinity) || pages.has(start) || (start && (!pages.get(0)?.next || start >= (total ?? Infinity)))) {
      return Promise.resolve();
    }
    let request = pending.get(start);
    if (!request) {
      request = fetchPage(start).catch(fail).finally(() => pending.delete(start));
      pending.set(start, request);
    }
    return request;
  }

  function row(index: number) {
    const start = startOf(index);
    return pages.get(start)?.items[index - start];
  }

  function snapshot() {
    return { row, total, directId, selected, selectedAt };
  }
  return { load, row, close, snapshot, page: (start: number) => pages.get(start) };
}
