import assert from "node:assert/strict";
import { test } from "node:test";
import { ciPanels } from "../src/lib/ci/view.ts";
import { sourceLocation, reviewRuns, historyRuns } from "../src/lib/ci/navigation.ts";
import { githubRun, gitlabRun } from "./fixtures/ci.ts";

test("history chooses another run, PR 42 and MR 84 require confirmed links", () => {
  const other = { ...githubRun, reviews: [], key: { ...githubRun.key, id: "2" } };
  const rows = [githubRun, other, gitlabRun];
  assert.deepEqual(historyRuns(rows, githubRun.sha), rows);
  assert.deepEqual(reviewRuns(rows, "github", 42), [githubRun]);
  assert.deepEqual(reviewRuns(rows, "gitlab", 84), [gitlabRun]);
  assert.deepEqual(reviewRuns(rows, "github", 84), []);
});

test("reject source traversal and URI, preserve line 48 and full SHA", () => {
  const sha = githubRun.sha;
  for (const path of ["../file", "dir/../file", "C:/file", "a\\b", "file:///etc", "https://example", "/etc", "./../etc", "abc\nd"]) {
    assert.equal(sourceLocation(path, 48, sha), null);
  }
  assert.equal(sourceLocation("file", 48, "HEAD"), null);
  assert.deepEqual(sourceLocation("test/integration/retry.test.ts:48", 48, sha),
    { rev: sha, path: "test/integration/retry.test.ts", line: 48, label: null });
});

test("an expanded job log stays mounted across compact mode until Escape", () => {
  assert.deepEqual(ciPanels(false, false, true), { list: true, detail: true });
  assert.deepEqual(ciPanels(true, false, true), { list: false, detail: true });
  assert.deepEqual(ciPanels(true, false, false), { list: true, detail: false });
  assert.deepEqual(ciPanels(true, true, false), { list: false, detail: true });
});
