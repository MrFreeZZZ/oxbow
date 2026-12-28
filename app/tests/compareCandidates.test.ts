import assert from "node:assert/strict";
import { test } from "node:test";
import { searchPattern } from "../src/lib/comparePattern.ts";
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

test("evicted ranges seek by offset while the first page and direct match stay pinned", async () => {
  const calls: number[] = [];
  const search = candidatePages({
    compareCandidatesPage: async ({ offset, limit }) => {
      calls.push(offset ?? 0);
      return { ...page(offset ?? 0, limit, 500), directId: offset ? null : "abcd" };
    },
    compareCandidatesTotal: async () => assert.fail(),
    stopReads: async () => {},
  }, "abcd", null, () => {}, assert.fail);
  await search.load(0);
  for (let i = 35; i < 500; i += 50) await search.load(i);
  assert.equal(search.row(35), undefined);
  assert.equal(search.row(0)?.id, "0");
  assert.equal(search.snapshot().directId, "abcd");
  await search.load(37);
  assert.equal(calls.at(-1), 35);
  assert.equal(search.row(37)?.id, "37");
  search.close();
});

test("empty results and out-of-range indices do not request more pages", async () => {
  let calls = 0;
  const search = candidatePages({
    compareCandidatesPage: async () => { calls++; return { ...page(0, 0, 0), next: null }; },
    compareCandidatesTotal: async () => assert.fail(),
    stopReads: async () => {},
  }, "", null, () => {}, assert.fail);
  for (const index of [-1, 0, 0, 25]) await search.load(index);
  assert.equal(search.snapshot().total, 0);
  assert.equal(calls, 1);
  search.close();
});

for (const source of ["page", "total"]) test(source + " failure closes the search and reports once", async () => {
  const errors: unknown[] = [];
  let stopped = 0;
  const search = candidatePages({
    compareCandidatesPage: async () => {
      if (source === "page") throw Error(source);
      return page(0, 10, null);
    },
    compareCandidatesTotal: async () => { throw Error(source); },
    stopReads: async () => { stopped++; },
  }, "", null, () => {}, e => errors.push(e));
  await Promise.all([search.load(0), search.load(0)]);
  await search.load(10);
  search.close();
  assert.equal(stopped, 1);
  assert.deepEqual(errors, [Error(source)]);
});

test("reference search debounces, detaches and ignores queued worker events after every outcome", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: FakeWorker[] = [];
  let failure = "";
  class FakeWorker {
    onmessage: ((event: { data: unknown[] }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    terminated = false;
    constructor() {
      if (failure === "create") throw Error("unavailable");
      workers.push(this);
    }
    postMessage() {
      if (failure === "send") throw Error("failed");
    }
    terminate() { this.terminated = true; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { value: FakeWorker, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else Reflect.deleteProperty(globalThis, "Worker");
  });
  const results: unknown[] = [];
  const start = () => searchPattern("^m", ["main"], result => results.push(result));
  start()();
  t.mock.timers.tick(120);
  assert.equal(workers.length, 0);
  for (const outcome of ["stop", "message", "error", "messageerror", "timeout"]) {
    const stop = start();
    t.mock.timers.tick(120);
    const worker = workers.at(-1)!;
    const { onmessage, onerror, onmessageerror } = worker;
    if (outcome === "stop") stop();
    if (outcome === "message") onmessage!({ data: [["main", 0, 1]] });
    if (outcome === "error") onerror!();
    if (outcome === "messageerror") onmessageerror!();
    if (outcome === "timeout") t.mock.timers.tick(1000);
    assert.ok(worker.terminated);
    assert.deepEqual([worker.onmessage, worker.onerror, worker.onmessageerror], [null, null, null]);
    onmessage!({ data: [] });
    onerror!();
  }
  for (failure of ["create", "send"]) {
    start();
    t.mock.timers.tick(120);
  }
  assert.ok(workers.at(-1)?.terminated);
  assert.deepEqual(results, [[["main", 0, 1]], null, null, null, null, null]);
});

test("a filtered consumer follows the cursor without requesting the unfiltered count", async () => {
  let counts = 0;
  const pages = candidatePages({
    compareCandidatesPage: async ({ cursor }) => cursor
      ? { ...page(10, 4, 14), next: null } : page(0, 10, null),
    compareCandidatesTotal: async () => ++counts,
    stopReads: async () => {},
  }, "", null, () => {}, assert.fail, { count: false });
  await pages.load(0);
  assert.equal(counts, 0);
  await pages.load(10);
  assert.equal(pages.page(10)?.items.length, 4);
  assert.equal(pages.page(10)?.next, null);
  pages.close();
});
