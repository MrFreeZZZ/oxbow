import { menuIcons, type MenuEntry } from "./Menu.svelte";
import type { OpEntry } from "./types";

export type OperationActions = {
  label: string;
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
  const items: MenuEntry[] = [
    { kind: "item", label: actions.label, icon: menuIcons.undo, off: !!actions.reason, detail: actions.reason ?? undefined, run: actions.write },
    { kind: "sep" },
  ];
  if (entry.before.worktree) {
    items.push({ kind: "item", label: "Compare with Now", icon: menuIcons.compare, run: actions.compare });
    if (entry.rewrites?.length) items.push({ kind: "item", label: "Compare Series", icon: menuIcons.compare, run: actions.series });
    items.push({ kind: "item", label: "Browse Saved Files", icon: menuIcons.folder, run: actions.saved }, { kind: "sep" });
  }
  return [
    ...items,
    { kind: "item", label: "Show in History", icon: menuIcons.history, detail, off: !sha, run: () => sha && actions.show(sha) },
    { kind: "item", label: "Create Branch from Commit…", icon: menuIcons.newBranch, off: !sha || actions.busy,
      detail: sha ? detail + " · Keeps only this commit" : detail, run: () => sha && actions.branch(sha) },
    { kind: "sep" },
    { kind: "item", label: "Copy SHA", icon: menuIcons.copy, detail, off: !sha, run: () => sha && actions.copy(sha, "Copied the commit SHA.") },
    { kind: "item", label: "Copy Operation Details", icon: menuIcons.copy,
      run: () => actions.copy(operationDetails(entry), "Copied the operation details.") },
  ];
}
