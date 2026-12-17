import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import type { Request } from "../src/lib/confirm.svelte.ts";
import type { RepoSettings } from "../src/lib/types.ts";

const source = fs.readFileSync(new URL("../src/lib/settingsWorktrees.ts", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const key = "oxbow.worktreefiles";

function settings(value?: string, saving?: Promise<void>) {
  const writes: unknown[][] = [];
  const failures: unknown[] = [];
  let request: Request | undefined;
  const worktreeFilesGroup: typeof import("../src/lib/settingsWorktrees.ts").worktreeFilesGroup =
    Function("confirm", "api", "load", "model", "menuIcons", js + "; return worktreeFilesGroup;")(
      { run: (next: Request) => { request = next; }, fail: (err: unknown) => { failures.push(err); } },
      { setGitConfigs: async (...args: unknown[]) => { writes.push(args); await saving; } },
      async () => {},
      { loading: false, worktreeFilesSaving: false }, {},
    );
  const group = worktreeFilesGroup({ path: "/repo", local: value === undefined ? {} : { [key]: value } } as RepoSettings);
  function open(index: number) {
    const control = group.rows.at(index)?.control;
    assert.ok(control?.type === "button");
    control.run({} as Parameters<typeof control.run>[0]);
    assert.ok(request?.fields?.[0]?.text);
    return { request, edit: request.fields[0].text.edit };
  }
  return { group, open, writes, failures };
}

test("Worktree Files reads only strings from the Git config list", () => {
  assert.deepEqual(settings('[".env.local",42,null,"nested/config.json"]').group.rows.map((r) => r.label),
    [".env.local", "nested/config.json", "Add a file"]);
  for (const value of [undefined, "{", '{"path":".env.local"}']) {
    assert.deepEqual(settings(value).group.rows.map((r) => r.label), ["No worktree files"]);
  }
});

test("another worktree file edit cannot overwrite a removal in flight", async () => {
  const saving = Promise.withResolvers<void>();
  const { group, open, writes, failures } = settings('[".env.local","nested/config.json"]', saving.promise);
  const edit = open(1).edit("nested/replacement.json");
  const remove = (index: number) => {
    const item = group.rows[index].more?.().find(e => e.kind === "item" && e.label === "Remove File");
    assert.ok(item?.kind === "item");
    return item.run();
  };
  const row = group.rows[1];
  const menuEdit = row.more!()[0];
  assert.ok(menuEdit.kind === "item" && row.control?.type === "button");
  assert.equal(menuEdit.label, "Edit…");
  assert.equal(menuEdit.run, row.control.run);
  const first = remove(0);
  assert.ok(group.rows[1].off?.());
  assert.ok(row.more!().every(e => e.kind !== "item" || e.off));
  await assert.rejects(edit.local!.run, /already being saved/);
  await remove(1);
  saving.resolve();
  await first;
  assert.deepEqual(writes, [["local", [[key, '["nested/config.json"]']], "/repo"]]);
  assert.match(String(failures[0]), /already being saved/);
  assert.equal(group.rows[1].off?.(), false);
});

test("a failed Git config write re-enables editing", async () => {
  const saving = Promise.withResolvers<void>();
  const { group, open } = settings('[".env.local"]', saving.promise);
  const edit = open(0).edit("replacement.json");
  const pending = edit.local!.run();
  assert.equal(group.rows[0].off?.(), true);
  saving.reject(new Error("Disk full"));
  await assert.rejects(pending, /Disk full/);
  assert.equal(group.rows[0].off?.(), false);
});

test("adding and editing worktree paths validate before saving", async () => {
  const { open, writes } = settings('[".env.local","nested/config.json"]');
  const add = open(-1);
  assert.equal(add.request.invalid, "Type a file path.");
  assert.equal(add.edit("   ").invalid, "Type a file path.");
  for (const path of ["../outside", "./file", "nest/.GIT/config", "a\\b", "C:file", "bad\x1fname", "/absolute", "a//b"]) {
    assert.equal(add.edit(path).invalid, "Use a file path relative to the repository root.", path);
  }
  assert.equal(add.edit(".env.local").invalid, "This file is already in the list.");
  const edit = open(0);
  assert.equal(edit.edit("nested/config.json").invalid, "This file is already in the list.");
  assert.equal(edit.edit(".env.local").invalid, null);
  const next = edit.edit("nested/new.json");
  assert.equal(next.invalid, null);
  await next.local!.run();
  assert.deepEqual(writes, [["local", [[key, '["nested/new.json","nested/config.json"]']], "/repo"]]);
});
