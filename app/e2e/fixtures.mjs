// The repositories the scenarios run on, made afresh in a temporary folder for each run.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};

/** `git(dir, "commit", "-m", "x")`: runs git there and gives back its output, trimmed. */
export function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function bareGit(dir, ...args) {
  if (ENV.OXBOW_HOME && git(dir, "--git-dir=.", "config", "--get", "safe.bareRepository") !== "explicit") {
    throw new Error("Acceptance lost safe.bareRepository=explicit");
  }
  return git(dir, "--git-dir=.", ...args);
}

export function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

export function read(dir, file) {
  return fs.readFileSync(path.join(dir, file), "utf8");
}

/** Lines `one`…`n`, each on its own line. */
export const lines = (n, word = "line") => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join("\n") + "\n";

/** A new repository at `dir` on main, with `count` commits: commit k changes src/fk.txt. */
export function repo(dir, count = 3) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (let k = 1; k <= count; k++) {
    write(dir, `src/f${k}.txt`, lines(20, `file ${k}`));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `Commit ${k}`);
  }
  return dir;
}

/** A rebase of `feature` onto main stopped on its first of two commits, each in conflict with
 *  main in a.txt and b.txt. */
export function rebaseInConflict(dir) {
  repo(dir, 1);
  write(dir, "a.txt", lines(10, "a"));
  write(dir, "b.txt", lines(10, "b"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Base");
  git(dir, "checkout", "-q", "-b", "feature");
  for (const step of [1, 2]) {
    write(dir, "a.txt", read(dir, "a.txt").replace(/^a 2.*$/m, `a 2 feature ${step}`));
    write(dir, "b.txt", read(dir, "b.txt").replace(/^b 8.*$/m, `b 8 feature ${step}`));
    git(dir, "commit", "-q", "-am", `Feature step ${step}`);
  }
  git(dir, "checkout", "-q", "main");
  write(dir, "a.txt", read(dir, "a.txt").replace(/^a 2$/m, "a 2 main"));
  write(dir, "b.txt", read(dir, "b.txt").replace(/^b 8$/m, "b 8 main"));
  git(dir, "commit", "-q", "-am", "Main changes a and b");
  git(dir, "checkout", "-q", "feature");
  try {
    git(dir, "rebase", "main");
  } catch {
    // Stopped on the first conflict, as wanted.
  }
  return dir;
}

/** A repository with a second worktree on branch `side`, in `<dir>-side`. */
export function withWorktree(dir) {
  repo(dir, 2);
  const side = `${dir}-side`;
  fs.rmSync(side, { recursive: true, force: true });
  git(dir, "worktree", "add", "-q", "-b", "side", side);
  return { main: dir, side };
}

/** A repository with submodules lib-a, lib-b and lib-c, each cloned a commit behind the one it
 *  records, which only their sources have; lib-c's source is moved away to `<dir>-gone`, so
 *  updating it fails until it is put back. */
export function submodulesOneFails(dir) {
  const src = `${dir}-src`;
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(`${dir}-gone`, { recursive: true, force: true });
  repo(dir, 1);
  for (const name of ["lib-a", "lib-b", "lib-c"]) {
    repo(path.join(src, name), 1);
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", path.join(src, name), `libs/${name}`);
    // Git takes submodules from folders only when told to.
    git(path.join(dir, "libs", name), "config", "protocol.file.allow", "always");
  }
  git(dir, "config", "protocol.file.allow", "always");
  git(dir, "commit", "-q", "-m", "Add three submodules");
  for (const name of ["lib-a", "lib-b", "lib-c"]) {
    const lib = path.join(src, name);
    write(lib, "NEXT", "the next commit\n");
    git(lib, "add", "-A");
    git(lib, "commit", "-q", "-m", `Next in ${name}`);
    git(dir, "update-index", "--cacheinfo", `160000,${git(lib, "rev-parse", "HEAD")},libs/${name}`);
  }
  git(dir, "commit", "-q", "-m", "Record the next commits");
  fs.renameSync(path.join(src, "lib-c"), `${dir}-gone`);
  return { dir, gone: `${dir}-gone`, source: path.join(src, "lib-c") };
}

/** One change reverted on disk, one partially staged, one deleted and recreated untracked. */
export function comparisonRepo(dir) {
  repo(dir, 36);
  for (const file of ["partial", "committed", "staged", "unstaged", "revert", "recreated", "conflict", "second"])
    write(dir, file + ".txt", "base 0\n");
  write(dir, ".gitignore", "*.ignored\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base revision");
  git(dir, "tag", "v1");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "checkout", "-qb", "feature");
  for (const file of ["partial", "committed", "revert"]) write(dir, file + ".txt", "head 1\n");
  git(dir, "commit", "-qam", "Feature revision");
  // The selected main branch is pinned after the first ten rows.
  for (let i = 1; i <= 9; i++) git(dir, "branch", "extra-" + i);
  for (const file of ["new-staged", "partial", "revert", "staged"]) write(dir, file + ".txt", "index 2\n");
  git(dir, "rm", "-q", "recreated.txt");
  git(dir, "add", "-A");
  write(dir, "revert.txt", "base 0\n");
  for (const file of ["partial", "unstaged", "recreated", "new"]) write(dir, file + ".txt", "disk 3\n");
  write(dir, "secret.ignored", "ignored\n");
  return dir;
}

/** Leave the chosen path unmerged without touching the other staged and unstaged changes. */
export function comparisonConflict(dir, file) {
  const versions = ["main:partial.txt", "feature:partial.txt", ":partial.txt"];
  const entries = versions.map((ref, i) => "100644 " + git(dir, "rev-parse", ref) + " " + (i + 1) + "\t" + file);
  git(dir, "update-index", "--force-remove", "--", file);
  execFileSync("git", ["update-index", "--index-info"], { cwd: dir, env: ENV, input: entries.join("\n") + "\n" });
  write(dir, file, "<<<<<<< ours\nhead 1\n=======\nindex 2\n>>>>>>> theirs\n");
}

// A real graph beyond History's first 2,000 rows, with deliberately different upstream names.
export function favoritesRepo(root, hash, refs) {
  const dir = path.join(root, hash + "-" + refs);
  const remote = dir + "-origin.git", linked = dir + "-review", clone = dir + "-clone";
  const [, major, minor] = git(root, "version").match(/git version (\d+)\.(\d+)/);
  const format = +major > 2 || +minor >= 98 ? "ref-storage-format" : "ref-format";
  const flag = "--" + format + "=" + refs;
  git(root, "init", "-q", "-b", "main", "--object-format=" + hash, flag, dir);
  // One import instead of thousands of git processes. No replace refs or hand-written refs.
  const commits = Array.from({ length: 2010 }, (_, i) => {
    const message = i ? "Revision " + i : "Deep ancestor";
    return `commit refs/heads/main
committer Fixture <fixture@example.com> ${1600000000 + i} +0000
data ${message.length}
${message}
M 100644 inline old.txt
data ${String(i).length}
${i}

`;
  });
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, env: ENV, input: commits.join("") });
  git(dir, "restore", "--source=HEAD", "--staged", "--worktree", ".");
  const ancestor = git(dir, "rev-list", "--max-parents=0", "HEAD");
  const file = "src/" + "long folder/".repeat(4) + "résumé 東京.txt";
  git(dir, "mv", "old.txt", "renamed.txt");
  write(dir, file, lines(30, "saved line"));
  write(dir, "image.bin", "binary\0data");
  for (let i = 0; i < 45; i++) write(dir, "docs/page-" + i + ".txt", lines(100, "section " + i));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Favorite changes");
  const tip = git(dir, "rev-parse", "HEAD");
  git(dir, "tag", "topic", ancestor);
  git(dir, "branch", "topic", "HEAD");
  git(root, "clone", "-q", "--bare", flag, dir, remote);
  bareGit(remote, "branch", "team/review", "refs/heads/main~1");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "fetch", "-q", "origin");
  git(dir, "branch", "--set-upstream-to=origin/team/review", "topic");
  git(dir, "worktree", "add", "-q", "-b", "review", linked, "HEAD~1");
  git(root, "clone", "-q", flag, remote, clone);
  for (const checkout of [dir, linked, clone]) {
    const actual = git(checkout, "rev-parse", "--show-object-format", "--show-" + format);
    if (actual !== hash + "\n" + refs) throw new Error(`Expected ${hash}/${refs} at ${checkout}, got ${actual}`);
  }
  write(dir, file, "staged edit\n");
  git(dir, "add", file);
  write(dir, file, "unstaged edit\n");
  write(dir, "scratch.txt", "untracked\n");
  return { dir, linked, clone, remote, ancestor, tip, file };
}
