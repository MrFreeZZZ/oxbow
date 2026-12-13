import type { Request } from "./confirm.svelte";
import type { History } from "./types";

export function offerBackup(request: Request, history: Pick<History, "refs" | "head">): Request {
  const action = request.action;
  if (!action) return request;
  let source = history.head.branch;
  let commit = history.head.commit;
  let reason: string;
  if (action.kind === "deleteBranch" && action.force) {
    source = action.name;
    reason = "delete";
  } else if (action.kind === "editStack") {
    source = action.plan.top;
    reason = "stack";
  } else if (action.kind === "reset" && action.mode === "hard") reason = "reset";
  else if (action.kind === "merge" && action.method === "rebase") reason = "rebase";
  else return request;
  const locals = history.refs.filter((ref) => ref.kind === "local");
  if (action.kind === "deleteBranch" || action.kind === "editStack") {
    commit = locals.find((ref) => ref.name === source)?.target ?? null;
  }
  if (!commit) return request;
  // A branch and a directory of branches cannot share the same name.
  const prefix = locals.some((ref) => ref.name === "backup") ? "backup-" : "backup/";
  const base = `${prefix}${(source ?? "HEAD").replaceAll("/", "-")}-before-${reason}`;
  let name = base;
  for (let n = 2; locals.some((ref) => ref.name === name || ref.name.startsWith(name + "/")); n++) name = base + "-" + n;
  const backup = { name, source, commit };
  const enabled = !!action.backup;
  const note = reason === "rebase" ? "Only the current branch will move." : "Keeps committed work only.";
  // Each edit rebuilds the sheet and its action. Carry the choice only to
  // sheets that still offer a backup, keeping their new fields and commands.
  const keep = (next: Request) => enabled
    ? next.options?.find((choice) => choice.backup && !choice.on)?.toggle() ?? next
    : next;
  return {
    ...request,
    fields: request.fields?.map(({ text, chips, ...field }) => ({
      ...field,
      text: text && { ...text, edit: (value) => keep(text.edit(value)) },
      chips: chips?.map((chip) => ({ ...chip, pick: async () => keep(await chip.pick()) })),
    })),
    options: [
      ...(request.options ?? []).map((option) => ({ ...option, toggle: () => keep(option.toggle()) })),
      {
        backup: true,
        label: "Create a backup branch",
        sub: `${name} · ${commit.slice(0, 7)} · ${note}`,
        on: enabled,
        toggle: () => offerBackup({ ...request, action: { ...action, backup: enabled ? undefined : backup } }, history),
      },
    ],
  };
}
