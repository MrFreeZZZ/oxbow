// The index and every query stay off the window's thread.
import { FileSearch, type FileSearchCursor } from "./browseTree";

export type FileSearchRequest = { paths?: string[]; reveal?: string; query: string; id: number; after: FileSearchCursor | null };
export type FileSearchResult = { id: number; hits: string[]; next: FileSearchCursor | null };

let index: FileSearch | null = null;
let latest = 0;
self.onmessage = (event: MessageEvent<FileSearchRequest>) => {
  const { paths, query, id, after, reveal } = event.data;
  if (paths) index = new FileSearch(paths);
  latest = id;
  // Let pending input replace an older query before spending time on it.
  setTimeout(() => {
    if (id === latest && index) self.postMessage({ id, ...index.page(query, 200, after, reveal) } satisfies FileSearchResult);
  }, 0);
};
