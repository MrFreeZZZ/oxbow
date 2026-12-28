import { approved, reviewedAction } from "./secretRecovery.ts";
// Every change to the repository goes through `run`: it shows the confirmation sheet with the
// git commands first (the design's rule, so people learn the commands), then runs the action in
// the same sheet with git's live output. A failure turns the sheet into the way out of it.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { api as windowApi } from "./api";
import { cannotRestore, oplog as windowOplog, revertInsteadRequest, undoRequest } from "./oplog.svelte";
import { prefs } from "./prefs.svelte";
import { addLine, cutLine } from "./liveLines";
import { errorLine } from "./reads";
import type { Action, ActionEvent, Failure, FixStep, GitCommand, NotKept, RefInfo, SecretFinding } from "./types";
import type { BranchPrefix } from "./branchPrefixes";

/** What a toast reports: an action done, a note, something to look at, or a failure. */
export type Tone = "done" | "info" | "warn" | "error";

/** A piece of the sheet's text: plain words, a branch capsule, a path or sha in mono, or a quoted message. */
export type Part = string | { branch: string; color: number } | { code: string } | { quote: string };

export type Icon =
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "fetch"
  | "download"
  | "pullRequest"
  | "pull"
  | "push"
  | "warn"
  | "key"
  | "offline"
  | "hook"
  | "checkout"
  | "branch"
  | "edit"
  | "drop"
  | "merge"
  | "rebase"
  | "cherry"
  | "revert"
  | "undo"
  | "stash"
  | "pop"
  | "reset"
  | "remote"
  | "box"
  | "tag"
  | "ignore"
  | "lines"
  | "lfs"
  | "bisect"
  | "worktree"
  | "fix"
  | "patch";

export interface Request {
  /** A question, e.g. "Discard changes in 2 files?" */
  title: string;
  /** One or two sentences with the details. */
  body: Part[];
  icon: Icon;
  /** Label of the action button. */
  button: string;
  /** Red button and icon for actions that throw work away. */
  danger?: boolean;
  /** Orange icon for a step worth a second look, e.g. leaving commits behind. */
  tone?: "warn";
  /** Another way to go, as a new confirmation, e.g. Create Branch First. */
  alt?: { label: string; request: () => Request };
  /** A way back, e.g. to the list of fixes: the sheet closes and this runs. */
  back?: { label: string; run: () => void };
  /** For a fix: its plan's steps, numbered above the commands, in these words. */
  stepWords?: (steps: FixStep[]) => StepLine[];
  /** Extra line in the footer, e.g. how to undo a discard. */
  note?: string;
  /** Title while it runs, e.g. "Pushing main to origin…". */
  status?: string;
  /** Short message shown after it succeeded. */
  done?: string;
  /** What Activity calls it once it ran, for an action with no `done` message, e.g. "Staged
   *  README.md"; without either, the title without its question mark. */
  past?: string;
  /** Inputs above the commands, e.g. the name of a new branch. */
  fields?: Field[];
  filterPreview?: {
    sample: string; result: string; status: string; auto: boolean; initial: boolean;
    edit: (sample?: string) => Request;
  };
  /** Checkboxes that change the commands, e.g. creating a backup branch. */
  options?: Choice[];
  /** Why the action button is off, e.g. an invalid branch name. */
  invalid?: string | null;
  /** Something to know before going ahead, in an orange box, e.g. submodule commits a push would leave behind. */
  warning?: { title: string; body: Part[] };
  /** A picture of the result above the commands, e.g. the commits a merge brings in. */
  preview?: Preview;
  /** Asks even with confirmations off, e.g. turning the secrets check off. */
  always?: boolean;
  /** A one-time override of a commit safeguard. Keep it left of the safe actions. */
  exception?: boolean;
  focusCancel?: boolean;
  withoutUndo?: boolean;
  /** A `local` request that force pushes, e.g. the push of a restack: it asks as a force push does. */
  forcePush?: boolean;
  /** Stopping on conflicts is expected: the sheet closes so they can be resolved. */
  resolveConflicts?: boolean;
  /** The way out when the action fails. */
  recover?: (failure: Failure) => Recovery | null;
  /** Refresh a changed comparison before asking again. */
  replan?: () => Promise<Request>;
  /** The message shown after it succeeded, from what git printed, e.g. the link GitLab gave. */
  said?: (output: string) => string;
  /** What Oxbow does once the action succeeded, e.g. open the new worktree's window; `output` is
   *  what the last command printed. */
  after?: (output: string) => void;
  /** Offered as Undo on the toast after it succeeded, e.g. putting a dropped stash back. */
  undo?: () => Request;
  /** Runs in the background instead of in the sheet, e.g. a fetch: the sheet closes on the
   *  button and this starts it. */
  background?: () => void;
  /** What the action goes over, listed before it runs, e.g. the files a download brings with
   *  their sizes; while it runs the same box shows how far each one is. */
  list?: ListItem[];
  /** For an action that goes over several things one at a time: why one failed, in words,
   *  from what git printed. */
  partWhy?: (error: string) => string;
  /** The git action; a request without one is `local`. */
  action?: Action;
  /** Something Oxbow does itself instead of git, e.g. putting its settings back to the
   *  defaults: the sheet shows the same step as shell commands, the button runs it, and the
   *  toast says what it returned. `comments` gives each command its own. */
  local?: { commands: string[]; comment?: string; comments?: (string | null)[]; run: () => Promise<string> };
}

/** A row of a request's list: a path in mono, or with `words` a line of text such as a commit's
 *  summary. Rows with a `group` go under its name, e.g. "3 commits" and then "4 files". */
export interface ListItem {
  name: string;
  meta: string;
  words?: boolean;
  wrap?: boolean;
  code?: boolean;
  group?: string;
}

/** A step of a fix as the sheet shows it: words with chips, a line under them, and the short
 *  title its commands get in the terminal. */
export interface StepLine {
  parts: Part[];
  sub?: string;
  head: string;
}

/** A small graph of what the action makes, and a verdict under it. */
export interface Preview {
  rows: PreviewRow[];
  verdict: { tone: "ok" | "warn" | "info"; parts: Part[] } | null;
}

export interface PreviewRow {
  /** 0 is the checked-out branch's line, 1 the other branch's. */
  lane: 0 | 1;
  color: number;
  summary: string;
  /** A short sha; null for a commit the action makes. */
  sha: string | null;
  /** merge: two colors; base: where the branches split; more: "and N more" in a line. */
  node: "commit" | "new" | "merge" | "base" | "more";
  /** For a merge node: the other branch's color. */
  other?: number;
  /** Shown faded: stays as it is. */
  muted?: boolean;
  /** Rows this one connects down to. */
  links: number[];
}

/** A checkbox of the sheet. */
export interface Choice {
  tooltip?: string;
  backup?: boolean;
  label: string;
  sub?: string;
  on: boolean;
  toggle: () => Request;
}

/** A labeled row of controls with an optional note beneath them. */
export interface Field {
  label: string;
  icon?: "tag" | "search-code" | "arrow-left-right";
  /** `multiline` for a commit message: Return makes a new line, ⌘Return runs the action. */
  /** `focus` puts the cursor in it when it appears, e.g. the search box Other… opens. */
  /** `prefixes` supplies the prefix picker. `branchRefs` enables existing branch suggestions. */
  text?: { value: string; placeholder?: string; multiline?: boolean; codePath?: string; focus?: boolean; prefixes?: BranchPrefix[]; branchRefs?: RefInfo[]; edit: (value: string) => Request };
  color?: { value: string; edit: (value: string) => Request };
  /** `off` says why a chip can't be picked. */
  chips?: { label: string; on: boolean; mono?: boolean; off?: string; pick: () => Request | Promise<Request> }[];
  note?: string;
  /** Shown instead of the note while the text can't be used, e.g. a name that is taken. */
  error?: string;
}

/** What the sheet offers after a failure. */
export interface Recovery {
  title: string;
  body: Part[];
  icon: Icon;
  tone: "warn" | "err";
  /** Runs right away: the sheet already shows its commands. With `next`, that runs after it
   *  in the same sheet, e.g. the fetch again once the SSH key is loaded. */
  /** `withoutUndo`: runs even when the state before can't be saved for Undo. */
  button?: { label: string; action: Action; status: string; done?: string; danger?: boolean; exception?: boolean; next?: Step; recover?: (failure: Failure) => Recovery | null; blocked?: string; withoutUndo?: boolean; checkOnly?: boolean };
  /** A button that does something besides git, e.g. Copy Public Key, then closes the sheet
   *  with its message. */
  act?: { label: string; run: () => Promise<string | void> };
  /** What Oxbow ran to find out why, shown under git's output. */
  checked?: TermLine[];
  /** The lines the secrets check stopped a commit on, listed above the commands. */
  secrets?: SecretFinding[];
  /** Opens another confirmation, e.g. Force Push…, or a new plan once the repository changed. */
  alt?: { label: string; directLabel?: string; danger?: boolean; exception?: boolean; request: () => Request | Promise<Request> };
  note?: string;
  /** Label of the button that closes the sheet. */
  close?: string;
}

/** An action the sheet runs, with what it says meanwhile and after. */
export interface Step {
  action: Action;
  status: string;
  done?: string;
}

export interface TermLine {
  kind: "cmd" | "out" | "err" | "hint" | "ok";
  text: string;
  /** A progress line the next one replaces, like `\r` in a terminal. */
  progress?: boolean;
  /** The line that stands for this many lines of output left out. */
  cut?: number;
}

type Phase = "ask" | "running" | "failed";

/** Actions that throw work away, rewrite history or send commits to a remote, which Undo can't
 *  take back: with "Risky only" these still ask. The rest (stage, commit, switch, pull…) run at
 *  once, and Activity lists their commands. */
const RISKY = new Set<Action["kind"]>([
  "discard",
  "discardHunk",
  "takeVersion",
  "restoreLocalVersion",
  "reset",
  "stashDrop",
  "stashRemoveFiles",
  "deleteBranch",
  "deleteRemoteBranch",
  "deleteMergedBranch",
  "deleteTag",
  "removeRemote",
  "abort",
  "abortRebase",
  "restore",
  "clearOperationLog",
  "worktreeRemove",
  "submoduleRemove",
  "lfsPrune",
  "editStack",
  "addToCommit",
  "reword",
  "push",
  "pullAndPush",
  "pushBranches",
  "pushTags",
]);

/** Actions that can change something the Operation Log doesn't keep: even when the settings say
 *  not to ask, these ask once the plan says what Undo can't bring back. */
const GAPS = new Set<Action["kind"]>(["discard", "discardChangelist", "reset", "restore", "takeVersion", "restoreLocalVersion", "worktreeRemove", "submoduleRemove", "resolve", "resolveWorking", "takeFile", "continue", "abort", "skip"]);

function isForcePush(action: Action): boolean {
  return (action.kind === "push" && action.force) || action.kind === "replayAndPush" || action.kind === "pushBranches";
}

/** Whether to show the sheet before running, from the Confirmations settings. A sheet that needs
 *  something typed or chosen, or can't run as it is, always shows. */
function shouldAsk(request: Request): boolean {
  if (request.always || request.fields?.length || request.invalid) return true;
  const action = request.action;
  const force = action ? isForcePush(action) : !!request.forcePush;
  if (force && prefs.get("oxbow.push.confirmForce")) return true;
  if (!prefs.get("oxbow.confirm.enabled")) return false;
  if (prefs.get("oxbow.confirm.scope") === "all") return true;
  if (!action) return !!request.danger || force;
  return !!request.danger || isRisky(action);
}

function isRisky(action: Action): boolean {
  return isForcePush(action) || RISKY.has(action.kind) || (action.kind === "merge" && action.method === "rebase") || (action.kind === "commit" && action.amend);
}

/** An action that ran and succeeded, for Activity: what it did and the commands git ran. */
export interface Ran {
  title: string;
  icon: Icon;
  action: Action;
  commands: string[];
  /** It went over several parts and these failed, in words, e.g. "icons failed". */
  failed?: string;
}

/** One of the things an action goes over one at a time, e.g. a submodule of Update All. */
export interface RunPart {
  name: string;
  state: "waiting" | "started" | "done" | "failed";
  /** What git printed when it failed. */
  error: string | null;
  /** The nested submodule that failed, when it wasn't this one. */
  inner: string | null;
  /** How much of it is done, in bytes, while that is known, e.g. a file a download brings. */
  bytes?: { done: number; total: number };
}

export class ConfirmState {
  request = $state<Request | null>(null);
  planning = $state(false);
  recovering = $state(false);
  #disposed = false;
  relinkRequired = $state(false);
  #announcing = $state(false);

  // Rename can finish in a background tab. Wait for its result (including async Undo)
  // and let the user read any Git error before starting the warning timer.
  showRelinkWarning(active: boolean) {
    if (!this.relinkRequired || !active || this.#announcing || this.request || this.toast || this.#disposed) return;
    this.relinkRequired = false;
    this.say("Could not update Favorites. Relink the branch manually.", "warn");
  }

  commands = $state<GitCommand[]>([]);
  /** What Undo can't bring back once the action ran, from the plan. */
  notKept = $state<NotKept[]>([]);
  /** For a fix: the plan's steps. */
  steps = $state<FixStep[]>([]);
  phase = $state<Phase>("ask");
  /** Runs without having asked: the sheet stays out of sight unless it takes a while or fails. */
  quiet = $state(false);
  /** An index action in Changes is running, or its previous snapshot still needs to be replaced. */
  indexUpdate = $state<"running" | number | null>(null);
  /** git's output while the action runs and after it failed. */
  lines = $state<TermLine[]>([]);
  status = $state("");
  /** Percent from git's progress lines, or null before any. */
  progress = $state<number | null>(null);
  /** What an action that goes over several things one at a time has done of each, e.g. Update All. */
  parts = $state<RunPart[]>([]);
  failure = $state<Failure | null>(null);
  recovery = $state<Recovery | null>(null);
  /** Commands the recovery button will run. */
  recoveryCommands = $state<GitCommand[]>([]);
  /** The message in the corner, with its kind: `id` changes with every new one, so it shows afresh. */
  toast = $state<{ text: string; tone: Tone; id: number; action?: { label: string; run: () => void } } | null>(null);
  /** The last action that ran and succeeded, e.g. the fetch after Add Key to Agent. */
  ran: Action | null = null;
  /** The Undo of the toast, when the action that showed it can be taken back. */
  toastUndo = $state<(() => Request) | null>(null);
  /** Runs a request the way the app does (with a reload after it); set by the app. */
  runner: ((request: Request) => void) | null = null;
  /** Hears of every action that ran and succeeded, e.g. Activity's Done list; set by the app. */
  onRan: ((ran: Ran) => void) | null = null;
  /** The commands git ran for the action, and the steps after it, so far. */
  #ranCommands: string[] = [];
  /** The action running, for its way on when it couldn't start without Undo. */
  #pendingApproval: string | null = null;
  #running: { action: Action; status: string; done?: string; withoutUndo: boolean } | null = null;
  /** What the sheet said before the action waited for another window, said again once it starts. */
  #beforeWaiting: string | null = null;
  /** Why the step that ran isn't in the Operation Log; null when it is. */
  #notLogged: string | null = null;
  #resolve: ((done: boolean) => void) | null = null;
  #onActionStart: (() => void) | null = null;
  /** Changes when the request changes or stops asking, even before the next plan is sent. */
  #planned = 0;
  #editTimer: ReturnType<typeof setTimeout> | undefined;
  /** How failures go on after a recovery button ran an action of its own. */
  #recover: ((failure: Failure) => Recovery | null) | null = null;
  #toastTimer: ReturnType<typeof setTimeout> | undefined;
  /** How long the toast has left, and since when that runs; a pointer over it stops the clock. */
  #toastLeft = 0;
  #toastSince = 0;
  #toastCount = 0;

  constructor(private readonly api: typeof windowApi = windowApi, private readonly oplog: typeof windowOplog = windowOplog, legacyEvents = true) {
    if (legacyEvents) getCurrentWindow()
      .listen<ActionEvent>("action-event", ({ payload }) => this.onEvent(payload))
      .catch(() => {});
  }

  /** Whether an action of this window runs now: the sheet keeps its last phase once it closes. */
  get running(): boolean {
    return this.phase === "running" && this.request !== null;
  }

  get alternativeLabel(): string | undefined {
    const alt = this.recovery?.alt;
    return alt?.directLabel && !prefs.get("oxbow.confirm.enabled") ? alt.directLabel : alt?.label;
  }

  get canGo(): boolean {
    return !!this.request && this.phase === "ask" && !this.planning && !this.request.invalid;
  }

  /** Ask, then run. Resolves to true once the action ran, false if it was cancelled or failed. */
  async run(request: Request, onActionStart?: () => void): Promise<boolean> {
    if (this.#disposed || this.request || this.#resolve) return false;
    this.#onActionStart = onActionStart ?? null;
    const done = new Promise<boolean>((resolve) => (this.#resolve = resolve));
    await this.#askOrRun(request);
    return done;
  }

  /** Show the sheet, or, when the settings say not to ask, run right away: then the sheet only
   *  shows up while it runs. */
  async #askOrRun(request: Request) {
    this.#recover = null;
    const mine = this.#planned;
    const ask = shouldAsk(request) || (await this.#losesWork(request));
    if (mine !== this.#planned || this.#disposed) return;
    this.recovering = false;
    if (ask) await this.#ask(request);
    else if (request.local) {
      this.quiet = true;
      this.request = request;
      this.#runLocal(request);
    } else if (request.background) {
      this.#finish(true);
      request.background();
    } else if (request.action) {
      this.quiet = true;
      this.request = request;
      // The sheet's own copy of the action: `#execute` knows the request's action by it, for
      // its Undo and what comes after.
      this.#execute(this.request.action!, request.status ?? request.title, request.done);
    }
  }

  go() {
    const request = this.request;
    if (!request || !this.canGo) return;
    if (request.background) {
      this.#finish(true);
      request.background();
    } else if (request.local) this.#runLocal(request);
    else if (request.action) this.#execute(request.action, request.status ?? request.title, request.done);
  }

  /** Show another version of the request, after a checkbox or chip changed it. */
  async change(request: Request | Promise<Request>) {
    if (!this.request || this.phase !== "ask") return;
    const mine = this.#resetPlanning(true);
    try {
      const next = await request;
      if (mine === this.#planned) await this.#ask(next, mine);
    } catch (err) {
      if (mine !== this.#planned) return;
      this.#fail({ kind: "other", output: String(err), incoming: [], remoteTip: null, hook: null });
    }
  }

  /** Show the request for the text just typed; its commands follow once typing pauses. */
  edit(request: Request) {
    if (!this.request || this.phase !== "ask") return;
    const mine = this.#resetPlanning(true);
    this.request = request;
    this.#editTimer = setTimeout(() => {
      if (mine === this.#planned) this.#ask(request, mine);
    }, 150);
  }

  /** Show a failure that happened elsewhere, e.g. a background fetch, with its way out.
   *  Resolves like `run`: true once the way out ran and succeeded. */
  async show(request: Request, failure: Failure, lines: TermLine[] = []): Promise<boolean> {
    if (this.request) return false;
    const done = new Promise<boolean>((resolve) => (this.#resolve = resolve));
    this.#recover = null;
    this.request = request;
    this.commands = [];
    this.lines = lines.filter((line) => !line.progress);
    await this.#fail(failure);
    return done;
  }

  /** Run the recovery's button, e.g. Pull and Push after a rejected push. */
  recover() {
    if (this.phase !== "failed" || this.recovering) return;
    const button = this.recovery?.button;
    if (!button || button.blocked) return;
    // A way out that runs another kind of action (Copy and Push after a force push) says how
    // its own failures go on; the rest go on with the request's.
    if (button.recover) this.#recover = button.recover;
    if (button.checkOnly) return this.#checkAgain(button.action, button.status);
    this.#execute(button.action, button.status, button.done, button.next, false, button.withoutUndo);
  }

  async #checkAgain(action: Action, status: string) {
    this.#resetPlanning();
    this.#setApproval(null);
    this.#running = { action, status, withoutUndo: false };
    this.status = status;
    this.#beforeWaiting = null;
    this.phase = "running";
    this.failure = null;
    this.recovery = null;
    this.lines = [];
    this.progress = null;
    this.parts = [];
    try {
      await this.api.recheckSecrets(action);
      this.#finish(false);
      this.#showToast("No secrets found. Review the changes before committing.", null, "done");
    } catch (error) {
      const failure = toFailure(error);
      if (failure.kind === "cancelled") this.#finish(false);
      else await this.#fail(failure);
    }
  }

  /** The recovery's other kind of button, e.g. Copy Public Key. */
  async act() {
    const act = this.recovery?.act;
    if (!act || this.recovering) return;
    this.recovering = true;
    try {
      const said = await act.run();
      if (act !== this.recovery?.act) return;
      this.#finish(false);
      if (said) this.#showToast(said, null, "done");
    } catch (err) {
      if (act === this.recovery?.act) this.#showToast(String(err), null, "error");
    } finally {
      if (act === this.recovery?.act) this.recovering = false;
    }
  }

  async openConsole() {
    const target = this.failure?.console;
    if (this.phase !== "failed" || !target) return;
    try {
      await this.api.openConsole(target);
    } catch (err) {
      this.#showToast(String(err), null, "error");
    }
  }

  /** Open the recovery's other choice, e.g. Force Push…, as a new confirmation. */
  async alternative() {
    const alt = this.recovery?.alt;
    if (!alt || this.recovering) return;
    this.recovering = true;
    try {
      const request = await alt.request();
      if (alt !== this.recovery?.alt) return;
      if (this.#running?.withoutUndo && this.failure?.kind === "secrets" && this.failure.secretApproval) {
        request.withoutUndo = true;
        request.note = (request.note ?? "") + " Undo is unavailable for this step.";
      }
      await this.#askOrRun(request);
    } catch (err) {
      if (alt === this.recovery?.alt) this.#showToast(String(err), null, "error");
    } finally {
      if (alt === this.recovery?.alt) this.recovering = false;
    }
  }

  stop() {
    if (this.phase === "running") this.api.stopAction().catch(() => {});
  }

  cancel() {
    if (this.phase !== "running") this.#finish(false);
  }

  /** With confirmations off: whether the action changes something Undo can't bring back, so it
   *  asks after all. */
  async #losesWork(request: Request): Promise<boolean> {
    if (!request.action || !GAPS.has(request.action.kind)) return false;
    const plan = await this.api.planAction(request.action).catch(() => null);
    return !!plan?.notKept.length;
  }

  async #ask(request: Request, mine = this.#resetPlanning(true)) {
    this.#recover = null;
    this.recovering = false;
    if (this.phase !== "ask") {
      this.phase = "ask";
      this.commands = [];
      this.steps = [];
      this.notKept = [];
    }
    this.quiet = false;
    this.request = request;
    this.lines = [];
    this.failure = null;
    this.recovery = null;
    if (request.local) {
      const { comment = null, comments } = request.local;
      this.commands = request.local.commands.map((display, i) => ({ args: [], comment: comments ? (comments[i] ?? null) : comment, display, input: null, before: null, todo: null }));
      this.notKept = [];
      this.steps = [];
      this.phase = "ask";
      this.planning = false;
      return;
    }
    if (!request.action) {
      this.commands = [];
      this.notKept = [];
      this.steps = [];
      this.phase = "ask";
      this.planning = false;
      return;
    }
    try {
      const plan = await this.api.planAction(request.action);
      if (mine !== this.#planned) return;
      this.commands = plan.commands;
      this.notKept = plan.notKept;
      this.steps = plan.steps ?? [];
      // An undo of a commit the remote already has: reverting it takes it back for everyone.
      const pushed = plan.notKept.find((n) => n.kind === "pushed");
      if (pushed?.kind === "pushed" && pushed.revert && !request.alt) {
        const commit = pushed.commits[0];
        this.request = { ...request, alt: { label: "Revert Instead", request: () => revertInsteadRequest(commit.id, commit.summary, pushed.branch) } };
      }
      this.phase = "ask";
      this.planning = false;
    } catch (err) {
      if (mine !== this.#planned) return;
      this.commands = [];
      this.notKept = [];
      this.steps = [];
      this.#fail({ kind: "other", output: String(err), incoming: [], remoteTip: null, hook: null });
    }
  }

  async #execute(action: Action, status: string, done?: string, next?: Step, chained = false, withoutUndo = false): Promise<void> {
    this.#resetPlanning();
    if (!chained) {
      this.#ranCommands = [];
      this.#notLogged = null;
    }
    this.parts = [];
    withoutUndo ||= !!this.request?.withoutUndo && action === this.request.action;
    this.#running = { action, status, done, withoutUndo };
    this.phase = "running";
    this.ran = null;
    this.status = status;
    this.#beforeWaiting = null;
    this.lines = [];
    this.progress = null;
    this.failure = null;
    this.recovery = null;
    // Only the request's own action can be undone, not a way out offered after it failed.
    const undo = this.request && action === this.request.action ? (this.request.undo ?? null) : null;
    const after = this.request && action === this.request.action ? this.request.after : undefined;
    const started = Math.floor(Date.now() / 1000);
    try {
      const onActionStart = this.#onActionStart;
      this.#onActionStart = null;
      onActionStart?.();
      const output = await this.api.performAction(action, withoutUndo);
      const completed = "secretApproval" in action || action.kind === "fix" && "secretApproval" in action.fix ? reviewedAction(action) : action;
      this.ran = completed;
      if (next) return this.#execute(next.action, next.status, next.done, undefined, true);
      const request = this.request;
      // A way out offered after a failure has its own words; the request's are for its action.
      const own = request && action === request.action;
      if (own && request.said) done = request.said(output);
      const title = done ?? (own ? (request.past ?? request.title.replace(/\?$/, "")) : status);
      const notLogged = this.#notLogged;
      const commands = this.#ranCommands;
      this.#finish(true);
      this.onRan?.({ title: firstSentence(title), icon: request?.icon ?? "box", action: completed, commands });
      after?.(output);
      // Two facts, said apart: the action is done; Undo can't take it back. Not a failure, so
      // nothing offers to run it again.
      if (notLogged !== null) this.#showToast(`${done ?? `${firstSentence(title)}.`} ${notLoggedWords(notLogged, withoutUndo)}`, null, "warn");
      else if (done) {
        this.#announcing = true;
        try { this.#showToast(done, undo ?? (await this.#undoFromLog(action, started)), "done"); }
        finally { this.#announcing = false; }
      }
    } catch (err) {
      const failure = toFailure(err);
      const replan = this.request?.replan;
      if (failure.kind === "changed" && replan) {
        try {
          await this.#ask(await replan());
          return;
        } catch (refreshError) {
          this.#fail({ ...failure, output: `${failure.output}\n${errorLine(String(refreshError))}` });
          return;
        }
      }
      if (failure.kind === "conflict" && this.request?.resolveConflicts) {
        this.#finish(false);
        this.#showToast("Stopped on conflicts, as expected. Pick what goes into each file.", null, "warn");
        return;
      }
      if (failure.kind === "cancelled") {
        const total = this.parts.length;
        const done = this.parts.filter((p) => p.state === "done").length;
        this.#finish(false);
        this.#showToast(done ? `Stopped after ${done} of ${total}. Nothing else was run.` : "Stopped. Nothing else was run.");
        return;
      }
      this.#fail(failure);
    }
  }

  /** Run a request's `local` step: it has no git output, so the sheet closes on success. */
  async #runLocal(request: Request) {
    this.#resetPlanning();
    this.phase = "running";
    this.status = request.status ?? request.title;
    this.lines = [];
    try {
      const said = await request.local!.run();
      this.#finish(true);
      if (said) this.#showToast(said, request.undo ?? null, "done");
    } catch (err) {
      // A step Oxbow did itself says what went wrong in words, under what ran before it.
      if (this.lines.length) this.lines = [...this.lines, { kind: "err", text: String(err) }];
      this.#fail({ kind: "other", output: String(err), incoming: [], remoteTip: null, hook: null });
    }
  }

  async #fail(failure: Failure) {
    const mine = this.#resetPlanning();
    this.failure = failure;
    this.#setApproval(failure.secretApproval ?? null);
    if (this.#disposed) return this.#finish(false);
    // Why Undo isn't ready, in one line, is in the sheet's words already: not again under them.
    const retryScan = failure.kind === "secretExpired" || failure.kind === "secretScan";
    const said = retryScan || failure.kind === "commitIdentity"
      || (failure.kind === "noUndo" && this.#running?.action.kind !== "useRemoteTag" && !failure.output.trim().includes("\n"));
    if (failure.output && !said && this.lines.every((line) => line.kind === "cmd" || line.kind === "hint")) {
      const lines = [...this.lines];
      for (const text of failure.output.split("\n")) addLine(lines, { kind: lineKind(text, true), text }, cutLine);
      this.lines = lines;
    }
    // It ran part way and stopped: what it changed isn't in the Operation Log either.
    if (this.#notLogged !== null) this.lines = [...this.lines, { kind: "hint", text: `Oxbow couldn’t write this step to the Operation Log, so Undo can’t take back what it changed: ${errorLine(this.#notLogged)}` }];
    const running = this.#running;
    const original = running?.action ?? this.request?.action;
    if (retryScan && original) {
      // A squash has already applied the merge. Only its continuation can be checked again.
      const action: Action = original.kind === "merge" && original.method === "squash"
        ? { kind: "continue", message: null } : reviewedAction(original);
      if (action.kind === "fix" && action.fix.kind === "addToLast" && failure.retryFixExpect) {
        action.expect = failure.retryFixExpect;
      }
      this.recovery = {
        title: failure.kind === "secretExpired" ? "Confirmation expired" : "Secrets check incomplete",
        body: [failure.output], icon: "key", tone: "warn", close: "Close",
        note: action.kind === "commit" && action.changelist ? "Your message is kept." : "Your staged files and message are kept.",
        button: { label: "Check Again", action, status: "Checking for secrets…", checkOnly: true },
      };
    } else if (failure.kind === "commitIdentity") {
      this.recovery = {
        title: "Set your Git identity",
        body: ["Git needs a name and email to commit in this repository. Open Git Settings to update them."],
        icon: "warn",
        tone: "err",
        act: { label: "Open Git Settings…", run: () => this.api.openSettings("repository-identity") },
        note: "",
      };
    } else if (failure.indexLock && (failure.kind === "indexLock" || failure.kind === "stashKept")) {
      const kept = failure.kind === "stashKept";
      const after = failure.output.includes("': File exists.") ? "Once the lock is released" : "After resolving the lock error";
      this.recovery = {
        title: kept ? "Your files wait in the stash" : "Git couldn’t lock the index",
        body: [
          ...(kept ? ["The earlier steps ran. Your uncommitted changes are still in the stash. "] : []),
          "Git couldn’t acquire the index lock at ",
          { code: failure.indexLock },
          kept ? `. ${after}, apply the stash in Stashes to bring them back.` : `. ${after}, try the action again.`,
        ],
        icon: "warn",
        tone: kept ? "warn" : "err",
        close: kept ? "OK" : undefined,
        note: "",
      };
    } else {
      this.recovery = failure.kind === "noUndo" && running && running.action.kind !== "useRemoteTag"
        ? noUndoRecovery(running, failure)
        : ((this.#recover ?? this.request?.recover)?.(failure) ?? null);
    }
    this.recoveryCommands = [];
    this.quiet = false;
    this.phase = "failed";
    // Some parts ran: Activity keeps what was done, with what failed.
    if (failure.kind === "partlyDone" && running && this.recovery) {
      const failed = this.parts.filter((p) => p.state === "failed").map((p) => (p.inner ?? p.name).split("/").pop());
      this.onRan?.({ title: this.recovery.title, icon: this.request?.icon ?? "box", action: running.action, commands: this.#ranCommands, failed: `${failed.join(", ")} failed` });
    }
    const button = this.recovery?.button;
    if (button && !button.blocked && !button.checkOnly) {
      const plan = await this.api.planAction(button.action).catch(() => ({ commands: [] }));
      if (mine === this.#planned) this.recoveryCommands = plan.commands;
    }
  }

  onEvent(event: ActionEvent) {
    if (event.kind === "autoFetchResumed" || event.kind === "fetchTargets") return;
    if (this.phase !== "running") return;
    if (event.kind === "notLogged") {
      this.#notLogged = event.reason;
      return;
    }
    if (event.kind === "waiting") {
      this.#beforeWaiting ??= this.status;
      this.status = waitingWords(event);
      this.lines = [...this.lines, { kind: "hint", text: "Two changes to one repository at once could get in each other’s way, so this starts once that one is done. Stop gives up waiting." }];
      return;
    }
    if (this.#beforeWaiting !== null) {
      this.status = this.#beforeWaiting;
      this.#beforeWaiting = null;
    }
    if (event.kind === "command") {
      this.lines = [...this.lines, { kind: "cmd", text: event.display }];
      this.#ranCommands.push(event.display);
      this.progress = null;
      return;
    }
    if (event.kind === "parts") {
      this.parts = event.names.map((name) => ({ name, state: "waiting", error: null, inner: null }));
      return;
    }
    if (event.kind === "part") {
      this.parts = this.parts.map((p) => (p.name === event.name ? { ...p, state: event.state, error: event.error, inner: event.inner } : p));
      return;
    }
    if (event.kind === "partProgress") {
      this.parts = this.parts.map((p) => (p.name === event.name ? { ...p, bytes: { done: event.done, total: event.total } } : p));
      return;
    }
    const percent = /(\d{1,3})%/.exec(event.text);
    if (percent) this.progress = Math.min(100, Number(percent[1]));
    const lines = [...this.lines];
    addLine(lines, { kind: lineKind(event.text, event.stderr), text: event.text, progress: event.progress }, cutLine);
    this.lines = lines;
  }

  /** Undo of the step the Operation Log just recorded for `action`, when there is one. */
  async #undoFromLog(action: Action, started: number): Promise<(() => Request) | null> {
    if (action.kind === "clearOperationLog") return null;
    const entry = await this.oplog.newest();
    return entry && !(entry instanceof Error) && entry.time >= started && !entry.failed && !cannotRestore(entry, false) ? () => undoRequest(entry) : null;
  }

  /** A short message in the top right corner, e.g. after copying a name. */
  say(text: string, tone: Tone = "info", action?: { label: string; run: () => void }, duration?: number) {
    this.#showToast(text, null, tone, action, duration);
  }

  /** Something that didn't work, e.g. the editor couldn't be opened: it stays until closed. */
  fail(err: unknown) {
    this.#showToast(String(err), null, "error");
  }

  /** Close the toast. */
  dismiss() {
    clearTimeout(this.#toastTimer);
    this.toast = null;
    this.toastUndo = null;
  }

  /** The pointer is over the toast: it waits. */
  hold() {
    if (!this.#toastLeft) return;
    clearTimeout(this.#toastTimer);
    this.#toastLeft = Math.max(1500, this.#toastLeft - (Date.now() - this.#toastSince));
  }

  /** The pointer left: the toast goes on with the time it had left. */
  release() {
    if (!this.toast || !this.#toastLeft) return;
    this.#toastSince = Date.now();
    this.#toastTimer = setTimeout(() => this.dismiss(), this.#toastLeft);
  }

  /** Take back what the toast reports. */
  undo() {
    const undo = this.toastUndo;
    this.toast = null;
    this.toastUndo = null;
    if (!undo) return;
    // The Settings window has no runner of its own.
    if (this.runner) this.runner(undo());
    else void this.run(undo());
  }

  #showToast(text: string, undo: (() => Request) | null = null, tone: Tone = "info", action?: { label: string; run: () => void }, duration?: number) {
    if (this.#disposed) return;
    clearTimeout(this.#toastTimer);
    this.toast = { text, tone, id: ++this.#toastCount, action };
    this.toastUndo = undo;
    // An error waits to be read and closed; an Undo or a warning stays a little longer, so there
    // is time to reach it.
    this.#toastLeft = duration ?? (action || tone === "error" ? 0 : undo || tone === "warn" ? 8000 : 5000);
    this.#toastSince = Date.now();
    if (this.#toastLeft) this.#toastTimer = setTimeout(() => this.dismiss(), this.#toastLeft);
  }

  /** How long the toast shows, for the bar that runs down on it; 0 for one that waits. */
  get toastTime(): number {
    return this.toast ? this.#toastLeft : 0;
  }

  #resetPlanning(planning = false) {
    clearTimeout(this.#editTimer);
    this.planning = planning;
    return ++this.#planned;
  }

  #setApproval(next: string | null) {
    const old = this.#pendingApproval;
    this.#pendingApproval = next;
    if (old && old !== next) void this.api.dismissSecretApproval(old).catch(() => {});
  }

  dispose() {
    this.#disposed = true;
    clearTimeout(this.#toastTimer);
    this.#finish(false);
  }

  #finish(done: boolean) {
    this.#resetPlanning();
    this.#recover = null;
    this.#onActionStart = null;
    this.#running = null;
    this.#setApproval(null);
    this.recovering = false;
    this.commands = [];
    this.recoveryCommands = [];
    this.lines = [];
    this.notKept = [];
    this.steps = [];
    this.parts = [];
    this.progress = null;
    this.#ranCommands = [];
    this.quiet = false;
    this.request = null;
    this.recovery = null;
    this.failure = null;
    this.#resolve?.(done);
    this.#resolve = null;
  }
}

/** What an action or fetch waits for, e.g. "Waiting for “Pull” in the billing-feature window…". */
export function waitingWords(event: { title: string; window: string }): string {
  return `Waiting for “${firstSentence(event.title)}” in the ${event.window} window…`;
}

/** The way on when the state before couldn't be saved for Undo: nothing ran yet, so it can be
 *  left as it is, or run without Undo. */
function noUndoRecovery(running: { action: Action; status: string; done?: string }, failure: Failure): Recovery {
  return {
    title: "Undo isn’t ready for this step",
    body: [
      // Oxbow's own words when it knows why, e.g. that .git/oxbow is a file; git's are under them.
      `Oxbow saves the repository’s state before each step, so Undo can take it back. This time it couldn’t, so nothing ran yet: ${(errorLine(failure.output) || "the snapshot failed").replace(/\.?$/, ".")}`,
    ],
    icon: "undo",
    tone: "warn",
    button: { label: "Continue Without Undo", action: failure.secretApproval ? approved(running.action, failure) ?? running.action : running.action, status: running.status, done: running.done, danger: isRisky(running.action), withoutUndo: true },
    note: "Nothing has changed. Cancel leaves it as it is.",
    close: "Cancel",
  };
}

/** The second fact of a toast after an action whose step isn't in the Operation Log. */
function notLoggedWords(reason: string, chosen: boolean): string {
  if (chosen) return "It ran without Undo, as chosen: the Operation Log has no step for it.";
  return `It isn’t in the Operation Log, so Undo can’t take it back: ${errorLine(reason)}`;
}

function toFailure(err: unknown): Failure {
  if (err && typeof err === "object" && "kind" in err) return err as Failure;
  return { kind: "other", output: String(err), incoming: [], remoteTip: null, hook: null };
}

/** "Unstaged 2 files" from "Unstaged 2 files. Your files do not change.", or "Staging" from "Staging…". */
export function firstSentence(text: string): string {
  return text.split(/(?<=[.!?])\s/)[0].replace(/(\.|…)$/, "");
}

export function lineKind(text: string, stderr: boolean): TermLine["kind"] {
  if (/^hint:/.test(text)) return "hint";
  if (/^(error|fatal):|^ ! |\[rejected\]|^CONFLICT/.test(text)) return "err";
  if (!stderr) return "out";
  return /^ [*+-] |^ {3}[0-9a-f]+\.\.[0-9a-f]+ |Successfully rebased|up to date/.test(text) ? "ok" : "out";
}

export const confirm = new ConfirmState();
