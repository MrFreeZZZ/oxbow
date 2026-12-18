// The index and every query stay off the window's thread.
import { fileFilterCounts, type FileFilterState, type FileFilterCounts } from "./fileFilter";
import { FileSearch, type FileSearchCursor } from "./browseTree";

export type FileSearchRequest = { paths?: string[]; reveal?: string; filter: FileFilterState; needCounts: boolean; id: number; after: FileSearchCursor | null };
export type FileSearchResult = { id: number; counts?: FileFilterCounts; hits: string[]; next: FileSearchCursor | null };

let index: FileSearch | null = null;
let latest = 0;
let counts: FileFilterCounts | undefined;
self.onmessage = (event: MessageEvent<FileSearchRequest>) => {
  const { paths, filter, id, after, reveal, needCounts } = event.data;
  if (paths) {
    index = new FileSearch(paths);
    counts = fileFilterCounts(paths);
  }
  latest = id;
  // Let pending input replace an older query before spending time on it.
  setTimeout(() => {
    if (id === latest && index) self.postMessage({ id, counts: needCounts ? counts : undefined, ...index.page(filter.text, 200, after, reveal, filter) } satisfies FileSearchResult);
  }, 0);
};
