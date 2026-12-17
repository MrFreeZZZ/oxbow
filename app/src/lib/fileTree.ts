import { historyFileKey } from "./historyFiles.ts";

type Path = { path: string };
type Folder<T> = { name: string; path: string; folders: Map<string, Folder<T>>; files: T[]; descendants: T[] };
type TreePosition = { key: string; parent: string | null; depth: number };
export type FileTreeFolder<T> = TreePosition & { kind: "folder"; path: string; name: string; files: T[]; open: boolean };
export type FileTreeRow<T> = FileTreeFolder<T> | (TreePosition & { kind: "file"; file: T });

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byName = (a: string, b: string) => collator.compare(a, b) || a.localeCompare(b);
const makeFolder = <T>(name: string, path: string): Folder<T> => ({ name, path, folders: new Map(), files: [], descendants: [] });

const folderKey = (group: string, path: string) => JSON.stringify([group, "folder", path]);

export function openFileAncestors(closed: Set<string>, group: string, path: string) {
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    closed.delete(folderKey(group, path.slice(0, i)));
  }
}

/** Flatten visible rows for the History viewport. The top-level directory keeps its own row. */
export function fileTree<T extends Path>(
  files: readonly T[],
  group: string,
  closed?: ReadonlySet<string>,
  keyOf: (file: T) => string = (file) => historyFileKey(group, file.path),
  order: "name" | "source" = "name",
): FileTreeRow<T>[] {
  // Ranked results and saves keep source order among siblings. A folder takes
  // the position of its first result, even among files at the same level.
  const rank = order === "source" ? new Map(files.map((file, index) => [file, index])) : null;
  const root = makeFolder<T>("", "");
  for (const file of files) {
    let node = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      let child = node.folders.get(name);
      if (!child) {
        child = makeFolder<T>(name, node.path ? `${node.path}/${name}` : name);
        node.folders.set(name, child);
      }
      child.descendants.push(file);
      node = child;
    }
    node.files.push(file);
  }

  const rows: FileTreeRow<T>[] = [];
  function append(node: Folder<T>, parent: string | null, depth: number) {
    const folders = [...node.folders.values()];
    if (!rank) {
      folders.sort((a, b) => byName(a.name, b.name));
      node.files.sort((a, b) => byName(a.path, b.path));
    }
    let next = 0;
    function leaves(before = Infinity) {
      while (next < node.files.length && (!rank || rank.get(node.files[next])! < before)) {
        const file = node.files[next++];
        rows.push({ kind: "file", key: keyOf(file), parent, depth, file });
      }
    }
    for (let folder of folders) {
      if (rank) leaves(rank.get(folder.descendants[0]));
      const names = [folder.name];
      while (depth > 0 && !folder.files.length && folder.folders.size === 1) {
        folder = folder.folders.values().next().value!;
        names.push(folder.name);
      }
      const key = folderKey(group, folder.path);
      const open = !closed?.has(key);
      rows.push({ kind: "folder", key, parent, depth, name: names.join(" / "), path: folder.path, files: folder.descendants, open });
      if (open) append(folder, key, depth + 1);
    }
    leaves();
  }
  append(root, null, 0);
  return rows;
}
