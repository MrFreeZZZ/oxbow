import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create, scenePath } from "../../scripts/mockups.mjs";
import { catalog } from "./catalog.mjs";
import { fileDiff, sources } from "./fixtures.js";
import { snapshot } from "./vite.mjs";

function workspace(t) {
  const base = mkdtempSync(join(tmpdir(), "oxbow-preview-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test("names cannot escape the workspace or replace edits", t => {
  const base = workspace(t);
  for (const name of ["", "..", "a/b", "/abs", "a\\b", "foo\n"]) assert.throws(() => scenePath(name, base));
  const path = scenePath("demo", base);
  assert.throws(() => create(path, "../other"));
  create(path, "menu");
  writeFileSync(join(path, "App.svelte"), "in progress");
  assert.throws(() => create(path, "screen"));
  assert.equal(readFileSync(join(path, "App.svelte"), "utf8"), "in progress");
  symlinkSync(path, scenePath("linked", base), "junction");
  assert.throws(() => scenePath("linked", base));
});

test("catalog finds a real call site and distinguishes required and optional props", () => {
  const entry = catalog("menu.svelte");
  assert.match(entry, /@lib\/Menu\.svelte/);
  assert.match(entry, /entries: MenuEntry\[\]/);
  assert.match(entry, /anchor\?: HTMLElement/);
  assert.match(entry, /app\/src\/.+\.svelte:\d+\s+<Menu\s/);
  assert.match(catalog("filter files"), /FileFilter/);
});

test("diff fixtures number both sides and supply matching whole-file content", () => {
  const diff = fileDiff("sample", "a\n-b\n+c\n+d\ne");
  assert.deepEqual(diff.hunks[0].lines.map(line => [line.oldLine, line.newLine]),
    [[1, 1], [2, null], [null, 2], [null, 3], [3, 4]]);
  assert.deepEqual([diff.file.additions, diff.file.deletions], [2, 1]);
  assert.deepEqual(sources.get(diff.old.id).map(line => line.text), ["a", "b", "e"]);
  assert.deepEqual(sources.get(diff.new.id).map(line => line.text), ["a", "c", "d", "e"]);
});

for (const name of ["screen", "settings", "dialog", "menu"]) {
  test(`${name} template exports one self-contained HTML page`, async t => {
    const directory = scenePath(name, workspace(t));
    create(directory, name);
    const file = await snapshot(directory);
    const html = readFileSync(file, "utf8");
    assert.equal(file, join(directory, "dist", "index.html"));
    assert.equal(html.match(/<script>/g)?.length, 1);
    assert.equal(html.match(/<\/script>/g)?.length, 1);
    assert.match(html, /<style>[\s\S]*--win:/);
    assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+stylesheet/);
    if (name === "screen") assert.match(html, /data:image\/svg\+xml;base64,/);
  });
}
