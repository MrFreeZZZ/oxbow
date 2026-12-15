export const repository = { name: "atlas", branch: "main", branches: ["main", "feature/retry", "release/1.2"] };
export const commits = [
  { id: "c4a71de", subject: "Retry failed requests", branch: "feature/retry" },
  { id: "1b26aa8", subject: "Document client options", branch: "main" },
];

// One hunk per file. Keep source lines in sync so Whole File and counts agree.
export const sources = new Map();

export function fileDiff(path, patch) {
  const before = [], after = [];
  let additions = 0, deletions = 0;
  const lines = patch.split("\n").map(line => {
    const added = line.startsWith("+"), removed = line.startsWith("-");
    const text = added || removed ? line.slice(1) : line;
    if (added) additions++;
    if (removed) deletions++;
    return {
      kind: added ? "added" : removed ? "removed" : "context", text, words: null,
      oldLine: added ? null : before.push({ text }),
      newLine: removed ? null : after.push({ text }),
    };
  });
  const oldLines = before.length, newLines = after.length;
  function source(side, content) {
    const id = side + ":" + path;
    sources.set(id, content);
    return { kind: "blob", id };
  }
  return {
    file: { path, oldPath: null, status: "modified", additions, deletions, binary: false },
    hunks: [{ header: `@@ -1,${oldLines} +1,${newLines} @@`, oldStart: 1, newStart: 1, oldLines, newLines, lines }],
    tooLarge: false, limited: false, lineEndings: ["LF", "LF"],
    old: source("old", before), new: source("new", after),
  };
}

export const diffs = [
  fileDiff("src/client.ts", "export const options = {\n-  retries: 1,\n+  retries: 3,\n+  timeout: 5000,\n}"),
  fileDiff("tests/client.test.ts", "test('retry', () => {\n-  expect(attempts).toBe(1)\n+  expect(attempts).toBe(3)\n})"),
  fileDiff("README.md", "# Atlas\n-Run once.\n+Retry failed requests."),
];
export const files = diffs.map(diff => diff.file);
