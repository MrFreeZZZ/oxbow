import assert from "node:assert/strict";
import { test } from "node:test";
import { moveProjectTab, normalizeProjectLayout, projectTextColor, visibleRepoTabs, type OpenRepoProject } from "../src/lib/repoProjects.ts";

const one: OpenRepoProject = { id: "one", name: "One", color: "blue", collapsed: false, paths: ["/a", "/c"] };
const two: OpenRepoProject = { id: "two", name: "Two", color: "red", collapsed: true, paths: ["/d"] };

test("project labels use Chromium's contrast choice for palette and custom colors", () => {
  assert.equal(projectTextColor("#007bed"), "#fff");
  assert.equal(projectTextColor("#f5bf00"), "#202124");
  assert.equal(projectTextColor("#3159aa"), "#fff");
  assert.equal(projectTextColor("#808080"), "#202124");
});

test("project members stay contiguous and use canonical worktree paths", () => {
  const layout = normalizeProjectLayout(["/a", "/b", "/c", "/d"], [one, two]);
  assert.deepEqual(layout.paths, ["/a", "/c", "/b", "/d"]);
  const tabs = layout.paths.map(canonicalPath => ({ repo: { canonicalPath, path: "/alias" + canonicalPath } }));
  assert.deepEqual(visibleRepoTabs(tabs, layout.projects).map(tab => tab.repo.canonicalPath), ["/a", "/c", "/b"]);
});

test("moving into another project or outside a group updates order and membership together", () => {
  const layout = normalizeProjectLayout(["/a", "/b", "/c", "/d"], [one, two]);
  const moved = moveProjectTab(layout, "/c", "two", "/d");
  assert.deepEqual(moved.paths, ["/a", "/b", "/c", "/d"]);
  assert.deepEqual(moved.projects.map(project => project.paths), [["/a"], ["/c", "/d"]]);
  const removed = moveProjectTab(moved, "/a", null, "/b");
  assert.deepEqual(removed.paths, ["/a", "/b", "/c", "/d"]);
  assert.deepEqual(removed.projects.map(project => project.id), ["two"]);
});

test("dropping the first project member before its own label makes it a standalone tab", () => {
  const layout = normalizeProjectLayout(["/a", "/b", "/c"], [one]);
  const removed = moveProjectTab(layout, "/a", null, "/a");
  assert.deepEqual(removed.paths, layout.paths);
  assert.deepEqual(removed.projects[0].paths, ["/c"]);
});
