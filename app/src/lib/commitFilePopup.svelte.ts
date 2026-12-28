import { untrack } from "svelte";
import { commitFileMenu as commitFileMenuInRepo, fileMenuAnchor, type CommitFileContext, type FileMenu } from "./changesMenu";
import type { RepoScope } from "./repoScope";
import type { FileChange } from "./types";

/** The list and diff use the same commands and the same asynchronous Blame check. */
export function commitFilePopup(scope: RepoScope, getId: () => string, context: (file: FileChange) => CommitFileContext) {
  const { api, nav } = scope;
  const commitFileMenu = commitFileMenuInRepo.bind(null, scope);
  let menu = $state.raw<({ x: number; y: number; alignRight?: boolean; buttonPath?: string | null } & FileMenu) | null>(null);
  $effect(() => {
    getId();
    nav.repo;
    scope.isActive();
    untrack(() => (menu = null));
  });
  function openFileMenu(event: MouseEvent, file: FileChange) {
    event.preventDefault();
    const commit = getId();
    const repo = nav.repo;
    let canBlame = $state(false);
    const ctx = context(file);
    const at = fileMenuAnchor(event);
    const opened = { x: at.x, y: at.y, alignRight: at.alignRight, buttonPath: at.fromButton ? file.path : null, ...commitFileMenu(repo, file, commit, ctx, () => canBlame) };
    menu = opened;
    if (file.status === "deleted" || file.submodule) return;
    // The diff's binary flag describes both sides, and is missing until inspection.
    api.fileIsBinaryAt(commit, file.path).then((binary) => {
      if (!binary && menu === opened && getId() === commit && nav.repo === repo)
        canBlame = true;
    }, () => {});
  }

  return { get menu() { return menu; }, openFileMenu, close: () => menu = null };
}
