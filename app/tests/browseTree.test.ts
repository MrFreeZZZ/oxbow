import { FileSearch, findFiles, foldersOf, leftOf, matchingFolders, browseText, stepRow, treeRows } from "../src/lib/browseTree.ts";
import type { TreeItem } from "../src/lib/types.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const folder = (path: string): TreeItem => ({ name: path.split("/").pop()!, path, kind: "folder", size: 0 });
const file = (path: string): TreeItem => ({ name: path.split("/").pop()!, path, kind: "file", size: 10 });

const folders = new Map<string, TreeItem[]>([
  ["", [folder("src"), file("README.md")]],
  ["src", [folder("src/bin"), file("src/lib.rs")]],
  ["src/bin", [file("src/bin/tool.sh")]],
]);

test("an open folder shows its entries under it, one level deeper", () => {
  const rows = (open: string[]) => treeRows(folders, new Set(open)).map((r) => `${"  ".repeat(r.depth)}${r.item.name}`);
  assert.deepEqual(rows([]), ["src", "README.md"]);
  assert.deepEqual(rows(["src"]), ["src", "  bin", "  lib.rs", "README.md"]);
  assert.deepEqual(rows(["src", "src/bin"]), ["src", "  bin", "    tool.sh", "  lib.rs", "README.md"]);
  // A folder open inside a closed one stays hidden.
  assert.deepEqual(rows(["src/bin"]), ["src", "README.md"]);
});

test("a file's folders open from the top down", () => {
  assert.deepEqual(foldersOf("src/bin/tool.sh"), ["src", "src/bin"]);
  assert.deepEqual(foldersOf("README.md"), []);
});

test("finding a file takes its words in order, names first", () => {
  const paths = ["docs/limit.md", "src/limit.rs", "src/routes.rs", "tests/limit_test.rs"];
  assert.deepEqual(findFiles(paths, "limit"), ["docs/limit.md", "src/limit.rs", "tests/limit_test.rs"]);
  assert.deepEqual(findFiles(paths, "src rs"), ["src/limit.rs", "src/routes.rs"]);
  assert.deepEqual(findFiles(paths, "rs src"), []);
  assert.deepEqual(findFiles(paths, "LIMIT", 1), ["docs/limit.md"]);
  assert.deepEqual(findFiles(paths, "  "), []);
  // A path that only has the word in a folder comes after the ones named by it.
  assert.deepEqual(findFiles(["limit/a.rs", "b/limit.rs"], "limit"), ["b/limit.rs", "limit/a.rs"]);
});

test("the arrows step through the rows and stop at the ends", () => {
  const paths = ["a", "b", "c"];
  assert.equal(stepRow(paths, "b", 1), "c");
  assert.equal(stepRow(paths, "c", 1), "c");
  assert.equal(stepRow(paths, "a", -1), "a");
  assert.equal(stepRow(paths, null, 1), "a");
  assert.equal(stepRow(paths, null, -1), "c");
  assert.equal(stepRow([], null, 1), null);
});

test("← closes an open folder, else goes up to its folder", () => {
  const open = new Set(["src"]);
  assert.deepEqual(leftOf({ item: folder("src"), depth: 0 }, open), { close: "src" });
  assert.deepEqual(leftOf({ item: file("src/lib.rs"), depth: 1 }, open), { go: "src" });
  assert.equal(leftOf({ item: file("README.md"), depth: 0 }, open), null);
});

test("a file's lines leave out the end of the last one", () => {
  assert.equal(browseText("a\nb\n"), "a\nb");
  assert.equal(browseText("a\r\nb"), "a\nb");
  assert.equal(browseText(""), "");
  assert.equal(browseText("a\rb\r\n\r\n"), "a\rb\n");
});

// A broad query keeps the exact name-first and locale order, including ties, while the
// bounded result omits thousands of additional matches. The same index serves later queries.
{
  const paths = Array.from({ length: 4000 }, (_, i) => `module-${4000 - i}/file-${i}.ts`);
  paths.push("file/other.ts", "FILE.ts", "file.ts", "special/a.ts");
  const index = new FileSearch(paths);
  const reference = (query: string, limit: number) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return paths.map((path) => ({ path, lower: path.toLowerCase() })).filter(({ lower }) => {
      let at = 0;
      return words.every((word) => { const found = lower.indexOf(word, at); at = found + word.length; return found >= 0; });
    }).sort((a, b) => Number(b.lower.split("/").pop()!.includes(words.at(-1)!)) - Number(a.lower.split("/").pop()!.includes(words.at(-1)!)) || a.path.localeCompare(b.path))
      .slice(0, limit).map((e) => e.path);
  };
  for (const query of ["file", "module ts", "SPECIAL", "no-match"]) {
    assert.deepEqual(index.find(query, 200), reference(query, 200));
  }
  assert.deepEqual(index.find("file", 0), []);
  assert.deepEqual(index.find("  "), []);
}

test("the path filter only offers another page if a further path matches", () => {
  for (const count of [199, 200, 201, 205]) {
    const paths = Array.from({ length: count }, (_, i) => `fixtures/file-${String(i).padStart(3, "0")}.toml`);
    const index = new FileSearch(paths);
    const first = index.page("file", 200);
    assert.deepEqual(first.hits, paths.slice(0, 200));
    assert.equal(first.next !== null, count > 200);
    if (first.next) assert.deepEqual(index.page("file", 200, first.next), { hits: paths.slice(200), next: null });
    assert.deepEqual(index.page(paths.at(-1)!, 200), { hits: paths.slice(-1), next: null });
  }
});

test("path pagination resumes across the name-first boundary in locale order", () => {
  const index = new FileSearch(["file/z.txt", "a/file.ts", "file/a.txt", "b/file.rs"]);
  const first = index.page("file", 2);
  assert.deepEqual(first.hits, ["a/file.ts", "b/file.rs"]);
  assert.deepEqual(index.page("file", 2, first.next), { hits: ["file/a.txt", "file/z.txt"], next: null });
});

test("List pages all files without turning a blank name search into a match", () => {
  const paths = Array.from({ length: 201 }, (_, i) => `src/bin/tool-${String(i).padStart(3, "0")}.sh`);
  const index = new FileSearch([...paths].reverse());
  const first = index.page("  ", 200);
  assert.deepEqual(first.hits, paths.slice(0, 200));
  assert.deepEqual(first.next, { pass: 0, index: 200 });
  assert.deepEqual(index.page("", 200, first.next), { hits: paths.slice(-1), next: null });
  assert.deepEqual(index.find("  "), []);
  assert.deepEqual(new FileSearch(paths.slice(1)).page("", 200).next, null);
});

test("returning to List includes the selected file and resumes on a page boundary", () => {
  const paths = ["a", "b", "c", "d", "e"];
  const index = new FileSearch(paths);
  assert.deepEqual(index.page("", 2, null, "c"), { hits: paths.slice(0, 4), next: { pass: 0, index: 4 } });
  assert.deepEqual(index.page("", 2, null, "missing"), index.page("", 2));
});

test("filtered folders contain only ancestors and matches in search order without reading the tree", () => {
  const hits = ["src/bin/tool.sh", "src/bin/z.sh", "src/lib.rs", "tool/a.rs"];
  const tree = matchingFolders(hits);
  const rows = treeRows(tree, new Set(tree.keys()));
  assert.deepEqual(rows.map(({ item }) => item.path), ["src", "src/bin", ...hits.slice(0, 3), "tool", hits[3]]);
  assert.deepEqual(treeRows(tree, new Set(["src"])).map(({ item }) => item.path), ["src", "src/bin", "src/lib.rs", "tool"]);
  assert.deepEqual(treeRows(folders, new Set()).map(({ item }) => item.path), ["src", "README.md"]);
});

test("Browse filters the full index before paging and retains multi-word ranking", () => {
  const paths = Array.from({ length: 402 }, (_, i) => `src/file${String(i).padStart(3, "0")}.${i % 2 ? "ts" : "js"}`);
  const index = new FileSearch(paths);
  const state = { text: "", type: [".ts"] };
  const first = index.page("", 200, null, undefined, state);
  assert.equal(first.hits.length, 200);
  assert.ok(first.hits.every(path => path.endsWith(".ts")));
  assert.deepEqual(index.page("", 200, first.next, undefined, state), { hits: ["src/file401.ts"], next: null });
  const byName = new FileSearch(["src/file/other.ts", paths[0], paths[1]]);
  assert.deepEqual(byName.page("SRC file", 2, null, undefined, state).hits, [paths[1], "src/file/other.ts"]);
  assert.equal(index.page("", 200).hits.length, 200);
});
