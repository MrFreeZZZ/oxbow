import assert from "node:assert/strict";
import { test } from "node:test";
import { candidatePages } from "../src/lib/compareCandidates.ts";
import type { CompareCandidatesPage } from "../src/lib/types.ts";

function page(start: number, length: number, total: number | null): CompareCandidatesPage {
  return {
    items: Array.from({ length }, (_, i) => ({
      id: String(start + i), summary: "commit", authorName: "name", authorEmail: "email", time: 0,
    })),
    next: "cursor", total, selected: null, directId: null, searchId: 12,
  };
}

test("late_page_cannot_replace_new_matches", async () => {
  const events: string[] = [];
  let resolve!: (p: CompareCandidatesPage) => void;
  let count!: (n: number) => void;
  const stopped: string[] = [];
  const api = {
    compareCandidatesPage: ({ query }: { query: string }) => query === "old"
      ? new Promise<CompareCandidatesPage>(done => { resolve = done; }) : Promise.resolve(page(10, 10, null)),
    compareCandidatesTotal: () => new Promise<number>(done => { count = done; }),
    stopReads: async (lanes: string[]) => { stopped.push(...lanes); },
  };
  const make = (q: string) => candidatePages(api, q, null, () => events.push(q), assert.fail);
  const old = make("old");
  const pending = old.load(0);
  old.close();
  const current = make("new");
  await current.load(0);
  resolve(page(0, 10, 10));
  await pending;
  assert.deepEqual(events, ["new"]);
  assert.equal(current.row(0)?.id, "10");
  current.close();
  count(30);
  await Promise.resolve();
  assert.deepEqual(events, ["new"]);
  assert.notEqual(stopped[0], stopped.at(-1));
});

test("show all seeks to the last row in bounded pages without replaying the walk", async () => {
  const calls: number[] = [];
  const api = {
    compareCandidatesPage: async ({ offset, limit }: { offset?: number; limit: number }) => {
      const start = offset ?? 0;
      calls.push(start);
      return page(start, Math.min(552 - start, limit), 552);
    },
    compareCandidatesTotal: async () => 552,
    stopReads: async () => {},
  };
  const search = candidatePages(api, "", null, () => {}, assert.fail);
  await search.load(0);
  await Promise.all([search.load(551), search.load(550)]);
  assert.deepEqual(calls, [0, 535]);
  assert.equal(search.row(551)?.id, "551");
  assert.equal(search.row(0)?.id, "0");
  search.close();
});

test("the next page is readable while counting and absorbs the pinned selection", async () => {
  let count!: (n: number) => void;
  const rows = page(10, 25, null);
  const api = {
    compareCandidatesPage: async ({ cursor, offset }: { cursor?: string; offset?: number }) => {
      if (!cursor) return { ...page(0, 10, null), selected: rows.items[17] };
      assert.equal(offset, undefined);
      assert.equal(cursor, "cursor");
      return rows;
    },
    compareCandidatesTotal: () => new Promise<number>(done => { count = done; }),
    stopReads: async () => {},
  };
  const search = candidatePages(api, "row", "27", () => {}, assert.fail);
  await search.load(0);
  assert.equal(search.snapshot().selected?.id, "27");
  await search.load(10);
  assert.equal(search.snapshot().total, null);
  assert.equal(search.snapshot().selectedAt, 27);
  assert.equal(search.row(27)?.id, "27");
  count(101);
  await Promise.resolve();
  assert.equal(search.snapshot().total, 101);
  search.close();
});
