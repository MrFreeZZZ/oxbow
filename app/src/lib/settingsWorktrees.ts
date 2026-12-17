import { api } from "./api";
import { confirm, type Request } from "./confirm.svelte";
import { menuIcons } from "./Menu.svelte";
import { load, model } from "./settingsModel.svelte";
import type { Group, Row } from "./settingsRows";
import type { RepoSettings } from "./types";

const KEY = "oxbow.worktreefiles";

function configuredFiles(repo: RepoSettings): string[] {
  try {
    const files: unknown = JSON.parse(repo.local[KEY] ?? "[]");
    return Array.isArray(files) ? files.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

async function save(repo: RepoSettings, paths: string[]) {
  if (model.worktreeFilesSaving) throw new Error("Worktree files are already being saved. Try again.");
  model.worktreeFilesSaving = true;
  try {
    await api.setGitConfigs("local", [[KEY, paths.length ? JSON.stringify(paths) : null]], repo.path);
    await load();
  } finally {
    model.worktreeFilesSaving = false;
  }
}

function edit(repo: RepoSettings, paths: string[], at: number | null, path: string): Request {
  const invalid = !path.trim()
    ? "Type a file path."
    : /[\\:\x00-\x1f]/.test(path) || path.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part))
      ? "Use a file path relative to the repository root."
      : paths.some((other, index) => index !== at && other === path) ? "This file is already in the list." : null;
  const next = at === null ? [...paths, path] : paths.map((other, index) => index === at ? path : other);
  return {
    title: at === null ? "Add a worktree file" : "Edit worktree file",
    body: ["Use a path relative to the repository root."],
    button: at === null ? "Add File" : "Save",
    icon: "worktree",
    always: true,
    invalid,
    fields: [{
      label: "Path",
      text: { value: path, placeholder: ".env.local", focus: true, edit: (value) => edit(repo, paths, at, value) },
      error: path && invalid ? invalid : undefined,
    }],
    local: {
      commands: [],
      run: async () => {
        await save(repo, next);
        return at === null ? "Added the worktree file." : "Saved the worktree file.";
      },
    },
  };
}

export function worktreeFilesGroup(repo: RepoSettings): Group {
  const paths = configuredFiles(repo);
  const busy = () => model.loading || model.worktreeFilesSaving;
  const rows = paths.map((path, at): Row => {
    const open = () => confirm.run(edit(repo, paths, at, path));
    return {
      id: `worktree-file:${at}`,
      label: path,
      mono: true,
      off: busy,
      control: { type: "button", label: "Edit…", run: open },
      more: () => [
        { kind: "item", label: "Edit…", icon: menuIcons.edit, off: busy(), run: open },
        { kind: "sep" },
        { kind: "item", label: "Remove File", danger: true, icon: menuIcons.drop, off: busy(),
          run: () => save(repo, paths.filter((_, index) => index !== at)).catch((err) => confirm.fail(err)) },
      ],
    };
  });
  rows.push({
    id: "worktree-file:add",
    label: paths.length ? "Add a file" : "No worktree files",
    off: busy,
    control: { type: "button", label: "Add…", run: () => confirm.run(edit(repo, paths, null, "")) },
  });
  return {
    title: "Worktree Files",
    foot: "Offer these ignored files when creating a worktree from this repository.",
    rows,
  };
}
