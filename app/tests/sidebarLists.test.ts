import assert from "node:assert/strict";
import { test } from "node:test";
import { SIDEBAR_INITIAL_LIMIT, nextSidebarLimit, shownSidebarRefs } from "../src/lib/sidebarLists.ts";

const refs = Array.from({ length: 42 }, (_, index) => ({ ref: { name: `branch-${index}` } }));

test("a sidebar list starts at 10 and adds up to 25 at a time", () => {
  const first = SIDEBAR_INITIAL_LIMIT;
  const second = nextSidebarLimit(first, refs.length);
  const last = nextSidebarLimit(second, refs.length);
  assert.equal(first, 10);
  assert.equal(second, 35);
  assert.equal(last, 42);
  assert.deepEqual(shownSidebarRefs(refs, first, null), refs.slice(0, 10));
  assert.deepEqual(shownSidebarRefs(refs, second, null), refs.slice(0, 35));
  assert.deepEqual(shownSidebarRefs(refs, last, null), refs);
  assert.deepEqual(shownSidebarRefs(refs.slice(0, 3), first, null), refs.slice(0, 3));
});

test("a selected ref past the limit stays visible once, including when its page opens", () => {
  const selected = refs[31];
  assert.deepEqual(shownSidebarRefs(refs, 10, selected.ref.name), [...refs.slice(0, 10), selected]);
  assert.deepEqual(shownSidebarRefs(refs, 35, selected.ref.name), refs.slice(0, 35));
});
