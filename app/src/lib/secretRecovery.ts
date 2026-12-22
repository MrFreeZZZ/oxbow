import { commitVerb } from "./commitChecks.ts";
import type { Action, Failure } from "./types";
import type { Recovery, Request } from "./confirm.svelte";

type Retry = Pick<Request, "body" | "status" | "done" | "resolveConflicts" | "recover" | "stepWords">;

/** Activity and any subsequent failure must never carry a spent approval. */
export function reviewedAction(action: Action): Action {
  if (action.kind === "fix" && action.fix.kind === "addToLast") {
    const { secretApproval: _id, ...fix } = action.fix;
    return { ...action, fix };
  }
  if ("secretApproval" in action) {
    const { secretApproval: _id, ...rest } = action;
    return rest;
  }
  return action;
}

export function approved(action: Action, failure: Failure): Action | null {
  const { secretApproval, retryFixExpect } = failure;
  if (!secretApproval) return null;
  if (action.kind === "fix" && action.fix.kind === "addToLast" && (retryFixExpect || failure.kind === "noUndo"))
    return { ...action, expect: retryFixExpect ?? action.expect, fix: { ...action.fix, secretApproval } };
  if (action.kind === "commit" || action.kind === "addToCommit" || action.kind === "continue")
    return { ...action, secretApproval };
  return null;
}

export function reportSize(failure: Pick<Failure, "secrets" | "secretsTruncated">): string {
  const n = failure.secrets?.length ?? 0;
  if (failure.secretsTruncated) return `Showing the first ${n} flagged lines. More were found. `;
  return n > 1 ? `${n} lines were flagged. ` : "";
}

export function secretRecovery(failure: Failure, action: Action, retry: Retry): Recovery {
  const findings = failure.secrets ?? [];
  const paths = [...new Set(findings.map(f => f.path))];
  const truncated = failure.secretsTruncated;
  const continuing = action.kind === "continue";
  const adding = action.kind === "addToCommit" || action.kind === "fix";
  const list = action.kind === "commit" && !!action.changelist;
  const amending = action.kind === "commit" && action.amend;
  const label = action.kind === "commit" ? commitVerb(action) + " Anyway" : continuing ? "Continue Anyway" : "Add Anyway";
  const unstage = action.kind === "commit" && !list && !truncated && paths.length > 0;
  const blocked = unstage && findings.some(f => f.canUnstage !== true) ? "Unstage is unavailable because a file name is ambiguous." : undefined;
  const next = approved(action, failure);
  const title = continuing ? "Possible secrets in the resolved changes"
    : list ? "Possible secrets in the changelist"
    : truncated || adding || !findings.length ? "Possible secrets in staged changes"
    : findings.length === 1 ? `Possible ${findings[0].kind} in ${paths[0]}`
    : `Possible secrets in ${paths.length === 1 ? paths[0] : paths.length + " files"}`;
  const detail = continuing ? "The resolved changes are still staged. These lines may come from the incoming branch."
    : adding ? "The files are staged. The commit is unchanged."
    : list ? "Review the flagged lines in this changelist."
    : "Oxbow stopped before committing. Remove any real secrets before you commit.";
  return {
    title, icon: "key", tone: "warn", secrets: findings,
    body: [reportSize(failure), detail, truncated && next ? ` ${label} includes all flagged lines, even those not shown.` : ""],
    button: unstage ? {
      label: paths.length === 1 ? "Unstage File" : `Unstage ${paths.length} Files`,
      action: { kind: "unstage", paths }, blocked,
      status: "Unstaging…", done: "Unstaged. Your edits and commit message are kept.",
    } : undefined,
    alt: !next ? undefined : {
      label: label + "…", danger: true, exception: true,
      request: () => ({
        ...retry, action: next, icon: "key", button: label, danger: true, exception: true, always: true, focusCancel: true,
        title: continuing ? "Do you really want to continue with possible secrets?" : adding ? "Do you really want to add changes with possible secrets?"
          : amending ? "Do you really want to amend the last commit with possible secrets?" : "Do you really want to commit possible secrets?",
        body: [...retry.body, truncated ? " This includes every flagged line, even those not shown." : " Revoke any real secrets before pushing."],
        note: "This exception applies to this attempt only.",
      }),
    },
    note: blocked ?? (adding ? "The files stay staged if you close." : list ? "Fix the file or move the line out of the changelist." : "Your message is kept."),
    close: "Close",
  };
}
