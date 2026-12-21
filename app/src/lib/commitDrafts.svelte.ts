// The commit message of the Changes panel, kept for each repository folder while the app runs
// and in localStorage after it quits.

import { splitMessage } from "./messageHistory";

export interface Draft {
  summary: string;
  description: string;
  amend: boolean;
  /** The commit Amend was turned on for: it replaces that one only. */
  amendOn: string | null;
  prefilled: string;
  /** Whether this draft has already had its chance to use a template. */
  templateChecked: boolean;
  /** The original template message, kept so restoring a draft cannot enable an unchanged commit. */
  template: string | null;
  /** Sign-off: the message ends with Signed-off-by (`--signoff`). It stays on for the folder
   *  until turned off, over commits. */
  signOff: boolean;
  /** The changelist Commit takes instead of the staged changes; null: the staged changes. */
  changelist: string | null;
}

// The commit message outlives the panel, so picking another commit and coming back keeps the
// draft. Each repository has its own: a message or Amend from one never lands in another.
const drafts = new Map<string, Draft>();
// It outlives the app too. Each folder has its own key, so a worktree keeps its own draft and
// two windows never write over each other's.
const DRAFT_KEY = "oxbow.commitDraft:";

const FORM_KEY = "oxbow.commitOpen:";

export function commitFormOpen(repo: string): boolean {
  try {
    return localStorage.getItem(FORM_KEY + repo) === "true";
  } catch {
    return false;
  }
}

export function rememberCommitForm(repo: string, open: boolean) {
  try {
    if (open) localStorage.setItem(FORM_KEY + repo, "true");
    else localStorage.removeItem(FORM_KEY + repo);
  } catch {
    // The form still works without persistent storage.
  }
}

function savedDraft(repo: string): Partial<Draft> {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY + repo) ?? "null");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function writeDraft(repo: string, draft: Draft) {
  const key = DRAFT_KEY + repo;
  if (!draft.summary.trim() && !draft.description.trim() && !draft.amend && !draft.signOff && !draft.changelist && !draft.template) {
    localStorage.removeItem(key);
  } else {
    localStorage.setItem(key, JSON.stringify(draft));
  }
}

export function saveDraft(repo: string, draft: Draft) {
  try {
    writeDraft(repo, draft);
  } catch {
    // Private mode or full storage: the draft lasts until the app quits.
  }
}

/** The commit message draft saved for the folder `repo`, as it was saved. */
export function savedMessage(repo: string): unknown {
  return drafts.get(repo) ?? savedDraft(repo);
}

/** The folder `from` was moved to `to`: its commit message goes along, unless `to` has one of
 *  its own. True when it went. */
export function moveMessage(from: string, to: string): boolean {
  if (from === to) return false;
  if (commitFormOpen(from)) {
    rememberCommitForm(to, true);
    if (commitFormOpen(to)) rememberCommitForm(from, false);
  }
  const draft = draftFor(from);
  if (!draft.summary.trim() && !draft.description.trim() && !draft.amend) {
    releaseDraft(from);
    return false;
  }
  const there = draftFor(to);
  if (there.summary.trim() || there.description.trim() || there.amend) {
    releaseDraft(from);
    return false;
  }
  Object.assign(there, $state.snapshot(draft));
  if (keepCommitMessage(to)) return true; // Keep the original on disk if storage is full.
  drafts.delete(from);
  saveDraft(from, { summary: "", description: "", amend: false, amendOn: null, prefilled: "", templateChecked: false, template: null, signOff: false, changelist: null });
  return true;
}

export function draftFor(repo: string): Draft {
  const known = drafts.get(repo);
  if (known) return known;
  const saved = savedDraft(repo);
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const summary = text(saved.summary);
  const description = text(saved.description);
  const template = typeof saved.template === "string" ? saved.template : null;
  const draft = $state<Draft>({
    summary,
    description,
    amend: saved.amend === true,
    amendOn: typeof saved.amendOn === "string" ? saved.amendOn : null,
    prefilled: text(saved.prefilled),
    templateChecked: !!(template || summary || description),
    template,
    signOff: saved.signOff === true,
    changelist: typeof saved.changelist === "string" ? saved.changelist : null,
  });
  drafts.set(repo, draft);
  return draft;
}

// Match the whitespace cleanup Git normally applies to a message passed with `-m`.
const comparableMessage = (message: string) => message.trim().replace(/[ \t\r\v\f]+$/gm, "").replace(/\n{3,}/g, "\n\n");

export function unchangedTemplate(draft: Draft, message: string): boolean {
  return draft.template !== null && draft.template === comparableMessage(message);
}

export async function initializeTemplate(draft: Draft, read: () => Promise<string | null>, stillOpen: () => boolean) {
  const eligible = () => stillOpen() && !draft.templateChecked && !draft.amend && !draft.changelist && !draft.summary && !draft.description;
  if (!eligible()) return;
  const template = await read().catch(() => null);
  if (!eligible()) return;
  draft.templateChecked = true;
  if (!template) return;
  const { summary, description } = splitMessage(template);
  if (!summary && !description) return;
  draft.summary = summary.replace(/[\u2028\u2029]+/g, " ");
  draft.description = description;
  draft.template = comparableMessage([draft.summary, description.trim()].filter(Boolean).join("\n\n"));
}

export function releaseDraft(repo: string) {
  if (!keepCommitMessage(repo)) drafts.delete(repo);
}

/** A closing tab must keep its message even when storage was full during typing. */
export function keepCommitMessage(repo: string): string | null {
  const draft = drafts.get(repo);
  if (!draft) return null;
  try {
    writeDraft(repo, $state.snapshot(draft));
    return null;
  } catch {
    return "Oxbow could not save a commit message draft. Copy or clear it before closing the tab.";
  }
}

/** Restart must not discard a message kept only in memory when localStorage is full. */
export function keepMessagesForRestart(): string | null {
  for (const repo of drafts.keys()) {
    if (keepCommitMessage(repo)) return "Oxbow could not save a commit message draft. Copy or clear it before restarting to install the update.";
  }
  return null;
}
