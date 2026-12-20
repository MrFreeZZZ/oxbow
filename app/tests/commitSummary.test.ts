import assert from "node:assert/strict";
import { commitSummary, summaryText } from "../src/lib/commitSummary.ts";
import { filterFileGroups } from "../src/lib/fileFilter.ts";
import type { CommitDetail, FileChange } from "../src/lib/types.ts";

const file = (path: string, status: FileChange["status"], oldPath: string | null = null): FileChange =>
  ({ path, status, oldPath, additions: 0, deletions: 0, binary: false });
const renamed = file("src/new.ts", "renamed", "src/old.ts");
const author = { name: "A. Author", email: "author@example.com", time: 0, offset: 19800 };
const detail: CommitDetail = {
  id: "0".repeat(40),
  summary: "Update files",
  body: "First paragraph.\n\nSecond paragraph.",
  author,
  committer: author,
  parents: [],
  files: [renamed, { ...file("logo.png", "added"), binary: true }, file("copy.ts", "copied", "source.ts"), file("gone.ts", "deleted")],
  shallowEnd: false,
  counted: true,
  countedFrom: 2,
};
const loaded = new Map([[renamed.path, { ...renamed, additions: 4, deletions: 2 }]]);
const date = "1 January 1970 at 05:30 (+0530)";
const context = {
  repository: "repo", path: "/work/repo", branches: "2 local · 1 remote", publication: "Publication status unknown", url: null,
  remotes: [{ name: "origin", fetchUrl: "https://github.com/o/r.git", pushUrl: "git@github.com:o/r.git" }],
};
const trunk = { color: 0, branch: null };
const summary = commitSummary(detail, loaded, date, trunk, "master");
const complete = commitSummary({ ...detail, countedFrom: 0 }, loaded, date, trunk, "master");
assert.equal(summary.binaryIncomplete, true);
assert.equal(complete.binaryIncomplete, false);
const quick = { ...detail, counted: false };
assert.equal(commitSummary(quick, loaded, date, trunk, "master").binaryIncomplete, true);
const allLoaded = new Map(detail.files.map(file => [file.path, file]));
assert.equal(commitSummary(quick, allLoaded, date, trunk, "master").binaryIncomplete, false);
assert.equal(complete.groups[0].files[0].binary, true);
assert.equal(summary.groups[0].files[0].binary, undefined);
assert.equal(commitSummary(detail, loaded, date, { color: 4, branch: "topic" }, "master").branch, "topic");
const unnamed = commitSummary(detail, loaded, date, { color: 4, branch: null }, "master");
assert.match(summaryText(unnamed, context), /\nCommit branch: Unknown\n/);
assert.deepEqual(summary.groups, [
  { name: "Added", files: [
    { path: "logo.png", status: "added", oldPath: null, origin: "", counts: null },
    { path: "copy.ts", status: "copied", oldPath: "source.ts", origin: "Copied from source.ts", counts: { additions: 0, deletions: 0 } },
  ] },
  { name: "Modified", files: [
    { path: "src/new.ts", status: "renamed", oldPath: "src/old.ts", origin: "Renamed from src/old.ts", counts: { additions: 4, deletions: 2 } },
  ] },
  { name: "Deleted", files: [{ path: "gone.ts", status: "deleted", oldPath: null, origin: "", counts: { additions: 0, deletions: 0 } }] },
]);
assert.equal(commitSummary({ ...detail, counted: false }, loaded, date, trunk, "master").groups[2].files[0].counts, null);
assert.equal(commitSummary(detail, new Map(), date, trunk, "master").groups[1].files[0].counts, null);
const empty = { ...detail, body: "", files: [] };
assert.match(summaryText(commitSummary(empty, loaded, date, trunk, "master"), context), /No description\.\n\nNo changes\.$/);
assert.match(summaryText(commitSummary({ ...empty, shallowEnd: true }, loaded, date, trunk, "master"), context), /No description\.\n\nThe full file list is unavailable in this shallow clone\.$/);
assert.match(summaryText(summary, { ...context, publication: "Confirmed by a recorded fetch", url: "https://github.com/o/r/commit/abc" }), /\nConfirmed by a recorded fetch\nCommit link: https:\/\/github\.com\/o\/r\/commit\/abc\n/);
assert.match(summaryText(summary, { ...context, remotes: [] }), /\nNo remotes\nPublication status unknown\n/);
assert.doesNotMatch(summaryText(summary, { ...context, publication: "Publication unverified · Found in local remote-tracking refs" }), /Commit link:/);

const groups = summary.groups.map(({ name, files }) => ({ label: name, files }));
assert.deepEqual(filterFileGroups(groups, { text: " OLD.ts " }), [groups[1]]);
assert.deepEqual(filterFileGroups(groups, { text: "SOURCE" })[0].files, [groups[0].files[1]]);
assert.equal(summaryText(summary, context), `Repository: repo
Path: /work/repo
Branches: 2 local · 1 remote
Commit branch: master
Remote · origin: https://github.com/o/r.git
Push: git@github.com:o/r.git
Publication status unknown

Update files

Commit: ${detail.id}
Author: A. Author <author@example.com>
Date: ${date}

First paragraph.

Second paragraph.

Added
logo.png
copy.ts  (Copied from source.ts)  +0 −0

Modified
src/new.ts  (Renamed from src/old.ts)  +4 −2

Deleted
gone.ts  +0 −0`);
