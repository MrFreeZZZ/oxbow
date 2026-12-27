import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokens, outputParts, commandForCopy, commandsForCopy, patchLines, stdinPaths, visiblePath } from "../src/lib/term.ts";
import type { GitCommand } from "../src/lib/types.ts";

test("the Stage preview escapes control characters and Copy preserves the full pathspec input", () => {
  const paths = [
    ":(literal)[draft].txt",
    "it's a space\nand \t a tab",
    ":(literal)back\\slash",
    "-$(echo substituted); && $HOME",
    "=echo",
    "control\u001b\u0085\u202e",
  ];
  const input = paths.join("\0") + "\0";
  const command: GitCommand = {
    args: ["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
    display: "cat",
    before: null,
    comment: null,
    input,
    todo: null,
  };
  assert.deepEqual(stdinPaths(command), paths);
  assert.equal(visiblePath(paths[0]), '"[draft].txt"');
  assert.equal(visiblePath(paths[1]), '"it\'s a space\\nand \\t a tab"');
  assert.equal(visiblePath(paths[5]), '"control\\u001b\\u0085\\u202e"');
  const copy = commandForCopy(command);
  assert.equal(commandsForCopy([command, command]), [copy, copy].join("\n"));
  assert.equal(commandForCopy({ ...command, args: ["apply", "--cached", "-"] }), "cat");
  if (process.platform !== "win32") {
    const result = spawnSync("sh", [], { input: copy, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, input);
  }
});

test("copied Pull checks backups against the fetched history before updating branches", { skip: process.platform === "win32" }, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "oxbow-copy-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = (file: string) => {
    writeFileSync(join(cwd, file), file);
    git("add", file);
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Local");
  git("config", "user.email", "local@example.com");
  git("config", "rebase.updateRefs", "true");
  git("remote", "add", "origin", ".");
  const root = commit("root");
  const saved = commit("shared");
  const backup = "backup/main-before-rebase-2";
  git("branch", backup);
  git("switch", "-qc", "upstream");
  git("update-ref", "refs/remotes/origin/upstream", commit("old"));
  git("switch", "-q", "main");
  const local = commit("local");
  git("branch", "topic");
  git("switch", "-qc", "replacement", root);
  const incoming = commit("replacement");
  git("branch", "-f", "upstream", incoming);
  git("switch", "-q", "main");
  const command = (...args: string[]): GitCommand => ({
    args, display: ["git", ...args].join(" "), comment: null, input: null, before: null, todo: null,
  });
  const fetch = command("fetch", "origin", "refs/heads/upstream");
  const rebase = { ...command("rebase", "--autostash", "FETCH_HEAD"), pullTracking: "refs/remotes/origin/upstream" };
  const run = (commands: GitCommand[]) => spawnSync("sh", ["-c", commandsForCopy(commands)], { cwd, env, encoding: "utf8" });
  const first = run([fetch, rebase]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(git("rev-parse", "HEAD~2"), incoming);
  assert.equal(git("rev-parse", backup), saved);
  assert.equal(git("rev-parse", "topic"), local);

  // With the only reachable backup on a shared ancestor, update-refs must stay on.
  git("branch", "backup/base-before-stack", incoming);
  git("branch", "-f", "topic", "HEAD^");
  git("switch", "-q", "upstream");
  const next = commit("next");
  git("switch", "-q", "main");
  const second = run([command("fetch", "--prune", "origin"), fetch, rebase]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(git("rev-parse", "HEAD~2"), next);
  assert.equal(git("rev-parse", "topic"), git("rev-parse", "HEAD^"));
  assert.equal(git("rev-parse", "backup/base-before-stack"), incoming);

  // A failed fetch must not reuse FETCH_HEAD or run the next command in Pull and Push.
  const failed = run([command("fetch", "origin", "refs/heads/missing"), rebase, command("branch", "unexpected")]);
  assert.notEqual(failed.status, 0);
  assert.equal(git("branch", "--list", "unexpected"), "");
});

test("Copy must not bypass the stash-list precondition or omit the patch on stdin", () => {
  const command: GitCommand = {
    args: ["reflog", "delete", "--rewrite", "--updateref", "refs/stash@{1}"],
    display: "git reflog delete --rewrite --updateref refs/stash@{1}",
    input: null, before: null, comment: null, todo: null,
  };
  assert.equal(commandsForCopy([{ ...command, args: ["stash", "store"], display: "git stash store" }, command]), "");
  assert.equal(commandsForCopy([{ ...command, args: ["apply", "--whitespace=nowarn", "-"], display: "git apply -", input: "patch" }]), "");
});

test("patch preview keeps the first hunk and counts omitted lines, including a bounded IPC response", () => {
  const head = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-before\n+after\n";
  const first = [
    { kind: "at", text: "@@ -1 +1 @@" },
    { kind: "del", text: "-before" },
    { kind: "add", text: "+after" },
  ];
  assert.deepEqual(patchLines(head), first);
  const large = head + " same\n".repeat(50_000);
  const lines = patchLines(large);
  assert.equal(lines.length, 16);
  assert.deepEqual(lines.slice(0, 3), first);
  assert.deepEqual(lines[15], { kind: "ctx", text: "… 49988 more lines" });
  assert.deepEqual(patchLines(head + " same\n".repeat(13), 50_003), lines);
  assert.equal(patchLines(head + " same\n".repeat(13)).at(-1)?.text, " same");
  assert.deepEqual(patchLines("GIT binary patch\nliteral 9"), [
    { kind: "ctx", text: "GIT binary patch" },
    { kind: "ctx", text: "literal 9" },
  ]);
});

test("SHA display accepts 7–64 hex digits and leaves paths and masks intact", () => {
  for (const width of [6, 7, 40, 41, 63, 64, 65]) {
    const id = "1".repeat(width);
    const valid = width >= 7 && width <= 64;
    assert.equal(tokens("git show " + id).at(-1)?.color === "var(--term-sha)", valid);
    const parts = outputParts(`${id}..${id} src/${id} ${id}/file ••••••`);
    assert.equal(parts.filter(p => p.kind === "sha").length, valid ? 2 : 0);
    assert.equal(parts.at(-1)?.kind, "mask");
  }
});
