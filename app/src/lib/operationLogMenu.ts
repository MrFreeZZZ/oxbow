import { menuIcons, type MenuEntry } from "./Menu.svelte";
import type { OpEntry } from "./types";

export type OperationActions = {
  label: string;
  icon: "history" | "rotate-cw" | "undo-2";
  reason: string | null;
  busy: boolean;
  write: () => void;
  compare: () => void;
  series: () => void;
  saved: () => void;
  show: (sha: string) => void;
  branch: (sha: string) => void;
  copy: (text: string, done: string) => void;
};

function operationDetails(entry: OpEntry) {
  const { headBefore, headAfter } = entry;
  return [
    entry.title + (entry.failed ? " (interrupted)" : ""), entry.detail,
    new Date(entry.time * 1000).toISOString(), "Operation " + entry.id,
    "Before: " + (headBefore.branch ?? "Detached") + " · " + (headBefore.commit ?? "Unborn"),
    "After: " + (headAfter.branch ?? "Detached") + " · " + (headAfter.commit ?? "Unborn"),
    ...entry.refs.map(ref => ref.name + " " + (ref.before ?? "—") + " → " + (ref.after ?? "—")),
  ].filter(Boolean).join("\n");
}

export function operationLogMenu(entry: OpEntry, after: boolean, actions: OperationActions): MenuEntry[] {
  const sha = (after ? entry.headAfter : entry.headBefore).commit;
  const detail = (after ? "After" : "Before") + " · " + (sha?.slice(0, 7) ?? "No commit yet");
  const write: MenuEntry = { kind: "item", label: actions.label, icon: actions.icon, off: !!actions.reason,
    detail: actions.reason ?? undefined, run: actions.write };
  const items: MenuEntry[] = after ? [] : [write, { kind: "sep" }];
  if (entry.before.worktree) {
    items.push({ kind: "item", label: "Compare with Now", icon: menuIcons.compare, run: actions.compare });
    if (entry.rewrites?.length) items.push({ kind: "item", label: "Compare Series", icon: "layers", run: actions.series });
    items.push({ kind: "item", label: "Browse Saved Files", icon: menuIcons.folder, run: actions.saved });
  }
  items.push(
    { kind: "item", label: "Show in History", icon: menuIcons.history, detail, off: !sha, run: () => sha && actions.show(sha) },
    { kind: "sep" },
    { kind: "item", label: "Copy SHA", icon: menuIcons.commit, detail, off: !sha, run: () => sha && actions.copy(sha, "Copied the commit SHA.") },
    { kind: "item", label: "Copy Operation Details", icon: menuIcons.copy,
      run: () => actions.copy(operationDetails(entry), "Copied the operation details.") },
    { kind: "sep" },
    { kind: "item", label: "Create Branch from Commit…", icon: menuIcons.newBranch, off: !sha || actions.busy,
      detail: sha ? detail + " · Keeps only this commit" : detail, run: () => sha && actions.branch(sha) },
  );
  if (after) items.push({ kind: "sep" }, write);
  return items;
}
