<script lang="ts">
  import { pressed, saveResolution } from "./shortcuts";
  import type { ColumnSearch } from "./conflictNavigation";
  import ConflictReview from "./ConflictReview.svelte";
  import { reviewDraft } from "./conflictReview";
  import ConflictGrid from "./ConflictGrid.svelte";
  import { buildConflictRows, baseNumbers, deletionRow, partialRows, pristine, type ConflictRow } from "./conflictRows";
  import { documentText, type Snapshot } from "./conflictSession";
  import FileListPane from "./FileListPane.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  // Draft coordinates stay independent of the stage order displayed in ConflictGrid.
  import { useRepoScope } from "./repoScope";
  import { reactiveSlot } from "./syntaxSlot.svelte";
  import TipCard from "./TipCard.svelte";
  import EditBox from "./EditBox.svelte";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { type Request } from "./confirm.svelte";
  import { diffSyntaxTheme, prefs } from "./prefs.svelte";
  import { EMPTY_RANGES, syntaxLanguage, type CodeRange, type SyntaxCheckpoint } from "./browseCodeSyntax";
  import { indexedSyntaxLines, indexedSyntaxText, lineSyntaxRanges, syntaxBlockOf, syntaxViewport } from "./syntaxViewport";
  import { hasWork, makeDraft, mergedCount, readDraft, takeDraft, type Draft, type DraftState, type DraftText, type OldDraft } from "./drafts";
  import {
    conflictGroups,
    clearConflictScans,
    KEPT_CONFLICTS,
    kindOf,
    linesOf,
    markOf,
    maskConflictMarkers,
    fileText,
    isMerged,
    unresolved,
    mergeSimple,
    markerRoles,
    markerStarts,
    openMarkers,
    resultOf,
    resultStarts,
    stepIndex,
    strayMarkers,
    toResolution,
    workingText,
    type Decision,
    conflictSides,
  } from "./conflicts";
  import type { Chunk, ConflictFile, ConflictSide, ConflictSource, History, MergeTool, Operation, WorkingTree } from "./types";
  import { NO_BRANCH_COLOR, relativeTime, shortId, splitPath, tint } from "./format";

  const scope = useRepoScope();
  const { kept } = scope;
  const { api, draftSaves, confirm } = scope;

  let {
    filesVisible, drawer, closeDrawer,
    folder,
    history,
    op,
    colorOf,
    version,
    run,
    refresh,
  }: {
    /** The working folder the screen is for: its draft is saved there whatever the window opens next. */
    folder: string;
    filesVisible: boolean;
    drawer: boolean;
    closeDrawer: () => void;
    history: History;
    op: Operation;
    colorOf: (name: string) => number;
    /** Goes up on every reload, so the lists reload too. */
    version: number;
    run: (request: Request) => Promise<boolean>;
    /** Reload the window, after the merge tool changed the repository. */
    refresh: () => void;
  } = $props();

  type Conflict = Extract<Chunk, { kind: "conflict" }>;
  /** A file written as text: what it is now, what it started as, to tell an edit, and how many
   *  of its lines are what is left of a conflict whose markers were partly deleted. */
  type Text = DraftText;
  /** What the screen had going, kept while the user is on another screen; `stages` says which
   *  versions of each file its decisions were made for. */
  type Saved = DraftState & { step: string };

  let tree = $state<WorkingTree | null>(null);
  let current = $state<string | null>(null);
  // Raw: a long file's lines are only read, and watching each of them would cost more than drawing.
  let file = $state.raw<ConflictFile | null>(null);
  let error = $state<string | null>(null);
  /** Decisions per file, one per conflict, kept while the user moves between files. */
  // A Map, as a conflicted file may be called `constructor` or `__proto__`.
  let choices = $state.raw(new Map<string, Decision[]>());
  /** Files being written as text. */
  let texts = $state.raw(new Map<string, Text>());
  /** The versions of each file in the index that its decisions and text were made for. */
  let stages = new Map<string, string>();
  /** Every file that was conflicted in this step, so resolved ones still show as done. */
  let seen = $state<string[]>([]);
  /** Conflicts Oxbow merged in files no longer in `choices`, as after a restart. */
  let merged = $state.raw(new Map<string, number>());
  /** Each file as its decisions or text would write it, for a draft that stops fitting it. */
  let results = new Map<string, string>();
  /** Writes the open file's entry in `results`, put off until a draft is saved or the file left:
   *  a long file's text costs more than a key typed. */
  let unwritten: (() => void) | null = null;
  const writeResult = () => {
    unwritten?.();
    unwritten = null;
  };
  /** Drafts made for other versions of a file, kept to compare with it. */
  let old = $state.raw(new Map<string, OldDraft>());
  /** The open file's old draft is shown in place of the result. */
  let comparing = $state(false);
  /** When the decisions on screen were last saved, or came back from a draft. */
  let draftAt = 0;
  /** What saving the draft last came to, shown apart from Save and Stage. */
  let draftNote = $state<{ kind: "saved"; at: number } | { kind: "failed"; why: string } | null>(null);
  /** The working folder the screen was opened for, read once: `folder` follows the window's
   *  repository, and a save that runs after it opened another must still go to this one. */
  const home = untrack(() => folder);
  /** The operation, its commit, and the commit checked out, that the decisions belong to. */
  let step = $state("");
  /** The conflict last stepped to in the open file; -1 before the first step. */
  let at = $state(-1);
  /** Leaving the text asks first, as typed text would be dropped. */
  let leaving = $state(false);
  /** The merge tool git opens; undefined until known. */
  let tool = $state<MergeTool | null | undefined>(undefined);
  /** The file open in the merge tool. */
  let waiting = $state<string | null>(null);
  let reloadTicket = 0;
  let openTicket = 0;
  // Replacing a whole draft starts a fresh editor history. Typing keeps the same view.
  let textSession = $state(0);
  let textBox = $state<ReturnType<typeof EditBox>>();
  const flushEditors = () => textBox?.flush();

  // Legacy coordinates are shared by all drafts. The merge grid displays ours first.
  const sides = $derived(conflictSides(op));
  const leftSide = $derived(sides.left);
  const leftLabel = $derived(sides.leftLabel);
  const rightLabel = $derived(sides.rightLabel);
  const labelOf = (side: ConflictSide) => (side === "ours" ? op.oursLabel : op.theirsLabel);
  const isRef = (name: string) => history.refs.some((r) => r.name === name);
  const leftColor = $derived(isRef(leftLabel) ? colorOf(leftLabel) : NO_BRANCH_COLOR);
  const rightColor = $derived(op.branch ? colorOf(op.branch) : NO_BRANCH_COLOR);

  const leftNote = $derived(
    op.kind === "merge"
      ? `Incoming · ${op.incomingCount} new ${op.incomingCount === 1 ? "commit" : "commits"} on ${leftLabel}`
      : op.kind === "rebase"
        ? `Upstream · the new base`
        : op.kind === "cherryPick"
          ? `Picked commit${op.commit ? ` · ${op.commit.summary}` : ""}`
          : op.kind === "revert"
            ? "The revert"
            : op.kind === "am"
              ? `The patch${op.step && op.step[1] > 1 ? ` ${op.step[0]} of ${op.step[1]}` : ""}${op.commit ? ` · ${op.commit.summary}` : ""}`
            : op.kind === "stashApply"
              ? `The stash${op.message ? ` · ${op.message}` : ""}`
              : op.incoming
              ? `Incoming · all changes of ${op.incoming}, as one commit`
              : "Squashed changes",
  );
  const rightNote = $derived(
    op.kind === "rebase"
      ? `Your commit${op.commit ? ` · ${shortId(op.commit.id)} ${op.commit.summary}` : ""}`
      : `Yours · ${rightLabel} is checked out`,
  );

  const conflicted = $derived(tree?.conflicted.map((f) => f.path) ?? []);
  let preview = $state.raw<{ path: string; text: string | null }>();
  let submitting = $state(false);
  // The confirmation closes before the refreshed working tree arrives.
  let nextPath = $state<string>();
  const saving = $derived(submitting || nextPath !== undefined);
  const groups = $derived(
    conflictGroups(tree?.conflicted ?? [], seen, tree?.staged ?? []).map((group, i) =>
      i ? { ...group, disabled: false, label: i === 1 ? "Staged" : group.label } : group,
    ),
  );

  function previewKeys(event: KeyboardEvent) {
    if (!scope.isActive() || confirm.request || event.isComposing || event.defaultPrevented) return;
    if ((event.target as HTMLElement)?.closest("input,textarea,[role=dialog],[role=menu]")) return;
    if (drawer && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeDrawer();
      return;
    }
    if (!preview) return;
    if (pressed("undo", event) || pressed("redo", event) || saveResolution(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  async function selectFile(path: string) {
    if (saving) return;
    if (drawer) closeDrawer();
    if (conflicted.includes(path)) return open(path);
    flushEditors();
    writeResult();
    const ticket = ++openTicket;
    current = path;
    file = null;
    preview = undefined;
    error = null;
    try {
      const text = await api.stagedConflictText(path);
      if (ticket === openTicket) preview = { path, text };
    } catch (err) {
      if (ticket === openTicket) error = String(err);
    }
  }

  async function save(request: Request) {
    if (saving || !current) return;
    submitting = true;
    const at = conflicted.indexOf(current);
    const next = conflicted[(at + 1) % conflicted.length];
    const path = current;
    try {
      await run({
        ...request,
        after: () => {
          if (current === path) nextPath = next;
        },
      });
    } finally {
      submitting = false;
    }
  }

  const resolved = $derived(groups[1].files);

  function conflictNote(path: string, left: number | null, strays: number) {
    const what = current === path && kind && kind.short !== "Text" ? kind.short : null;
    if (left === null) return what ?? "Conflicted";
    if ((!texts.has(path) || texts.get(path)?.edits && !texts.get(path)?.plain)) return left ? (what ?? left + " unresolved") : "Ready to stage";
    const note = left
      ? `${left} ${left === 1 ? "conflict" : "conflicts"} left`
      : strays
        ? `${strays} stray ${strays === 1 ? "marker" : "markers"}`
        : "Ready to mark resolved";
    return [what, note, texts.has(path) && "as text"].filter(Boolean).join(" · ");
  }

  async function reload() {
    const ticket = ++reloadTicket;
    ++openTicket;
    flushEditors();
    try {
      const next = await api.workingTree();
      if (ticket !== reloadTicket) return;
      const following = nextPath;
      nextPath = undefined;
      tree = next;
      error = null;
      const key = `${op.kind}:${op.commit?.id ?? ""}:${history.head.commit ?? ""}`;
      const paths = next.conflicted.map((f) => f.path);
      if (key !== step) {
        openTicket++;
        preview = undefined;
        file = null;
        // Back on the screen in the same step: the decisions are still there. Otherwise they
        // come from the draft on disk, as after Oxbow was quit.
        const saved = kept.get<Saved>(KEPT_CONFLICTS);
        const draft = saved?.step === key ? null : await loadDraft();
        if (ticket !== reloadTicket) return;
        const state =
          saved?.step === key
            ? { ...saved, seen: [...saved.seen, ...paths.filter((p) => !saved.seen.includes(p))] }
            : takeDraft(draft, key, paths, op.yours);
        choices = state.choices;
        texts = state.texts;
        stages = state.stages;
        results = state.results;
        old = state.old;
        seen = state.seen;
        merged = state.merged ?? new Map();
        step = key;
        if (draft?.step === key) draftAt = draft.savedAt;
        if (draft) tellRestored(draft, state);
      } else {
        seen = [...seen, ...paths.filter((p) => !seen.includes(p))];
      }
      if (
        preview &&
        current === preview.path &&
        !paths.includes(current) &&
        (seen.includes(current) || next.staged.some((f) => f.path === current))
      )
        return selectFile(current);
      const path = current && paths.includes(current) ? current : following && paths.includes(following) ? following : (paths[0] ?? null);
      await open(path, true);
    } catch (err) {
      if (ticket === reloadTicket) {
        nextPath = undefined;
        error = String(err);
      }
    }
  }

  async function loadDraft(): Promise<Draft | null> {
    try {
      // A save still on its way, e.g. from the screen as it was a moment ago, lands first.
      await draftSaves.flush();
      return readDraft(await api.conflictDraft(home));
    } catch (err) {
      draftNote = { kind: "failed", why: String(err) };
      return null;
    }
  }

  /** Say what came back from the draft, as the decisions on screen don't say they are old. */
  function tellRestored(draft: Draft, state: DraftState) {
    const back = conflictedNow().filter((p) => hasWork(state.choices.get(p), state.texts.get(p))).length;
    const when = since(draft.savedAt);
    if (back) confirm.say(`Your draft from ${when} is back: ${back} ${back === 1 ? "file" : "files"} as you left ${back === 1 ? "it" : "them"}.`, "info");
  }

  /** "2 min ago", "yesterday 17:05": when a draft was saved, inside a sentence. */
  const since = (ms: number) => relativeTime(ms / 1000).replace(/^(Just|Yesterday)/, (word) => word.toLowerCase());

  const conflictedNow = () => tree?.conflicted.map((f) => f.path) ?? [];

  async function open(path: string | null, again = false) {
    flushEditors();
    writeResult();
    const ticket = ++openTicket;
    if (!again || path !== current) {
      reviewKey = "";
      at = -1;
      leaving = false;
      comparing = false;
      gridBase = false;
    }
    preview = undefined;
    current = path;
    if (file?.path !== path) file = null;
    error = null;
    if (!path) {
      file = null;
      return;
    }
    try {
      const next = await api.conflictFile(path);
      if (current !== path || next.path !== path || ticket !== openTicket) return;
      // Decisions made for other versions of the file, as after an abort and a new merge, start
      // over: the same number of conflicts is no sign they still fit. What they made is kept,
      // to compare.
      writeResult();
      const was = stages.get(path);
      stages.set(path, next.stages);
      if (was !== undefined && was !== next.stages) {
        if (hasWork(choices.get(path), texts.get(path))) {
          old = new Map(old).set(path, { path, result: results.get(path) ?? texts.get(path)?.text ?? "", savedAt: draftAt || Date.now() });
        }
        results.delete(path);
        choices = new Map(choices);
        choices.delete(path);
        if (texts.has(path)) {
          texts = new Map(texts);
          texts.delete(path);
        }
      }
      // Older versions automatically saved untouched Git markers as a text draft.
      // Only migrate that exact snapshot. An explicit Edit as Text stays editable.
      const untouched = pristine(next.chunks, next.worktree, next.openEnd);
      const saved = texts.get(path);
      if (saved && next.ours !== next.theirs) {
        // Older versions allowed Use as Text on modify/delete. Only a whole
        // stage can resolve it. Keep the text available for comparison.
        old = new Map(old).set(path, { path, result: saved.text, savedAt: draftAt || Date.now() });
        texts = new Map(texts);
        texts.delete(path);
        choices = new Map(choices).set(path, [null]);
      } else if (untouched && saved && !saved.plain && !saved.edits && saved.start === next.worktree && saved.text === next.worktree &&
          !choices.get(path)?.some(d => d !== null)) {
        texts = new Map(texts);
        texts.delete(path);
      }
      if (!hasWork(choices.get(path), texts.get(path)) && next.worktree != null && next.chunks.length && !untouched) {
        texts = new Map(texts).set(path, workingText(next)!);
      }
      file = next;
      const count =
        next.base && next.ours !== next.theirs && next.text && !next.binary && !next.link
          ? 1
          : next.chunks.filter((c) => c.kind === "conflict").length;
      if ((!next.base && choices.get(path)?.includes("base")) ||
          (next.base && next.ours !== next.theirs && choices.get(path)?.some((d) => d !== null && d !== "left" && d !== "right" && d !== "base"))) {
        old = new Map(old).set(path, { path, result: results.get(path) ?? "", savedAt: draftAt });
        choices = new Map(choices).set(path, []);
      }
      if (choices.get(path)?.length !== count) choices = new Map(choices).set(path, Array(count).fill(null));
    } catch (err) {
      if (ticket === openTicket) error = String(err);
    }
  }

  $effect(() => {
    version;
    op;
    untrack(() => reload());
  });

  $effect(() => {
    if (!step || !tree) return;
    // The open file's result, when its decisions were made for the versions on screen.
    if (file && current === file.path && stages.get(current) === file.stages) {
      const [of, path, decisions, text, by] = [file, current, picked, asText, sides];
      const original = deleted && decisions[0] === "base" ? stageSources.base?.text : undefined;
      unwritten = () => {
        const first = decisions[0];
        if (!of.chunks.length && first === "base") {
          if (original !== undefined) results.set(path, original);
        } else if (!of.chunks.length && (first === "left" || first === "right")) {
          results.set(path, of[by[first]] ? of.worktree ?? "" : "");
        } else results.set(path, resultOf(of, decisions, text, by));
      };
    }
    const state: Saved = { step, choices, texts, stages, results, old, seen, merged };
    kept.set(KEPT_CONFLICTS, state);
    const paths = conflicted;
    const yours = op.yours;
    const make = () => {
      writeResult();
      return makeDraft(state.step, state, paths, Date.now(), yours);
    };
    // A long file's draft is large to write, so it waits for a longer pause in the typing.
    const pause = (starts.at(-1) ?? 0) > 20_000 ? 1500 : 300;
    draftSaves.later(home, make, pause, (note) => {
      if (note.kind !== "failed") draftAt = note.at;
      draftNote = note.kind === "dropped" ? null : note;
    });
  });

  const flush = () => void draftSaves.flush();

  onMount(() => {
    api
      .mergeTool()
      .then((found) => (tool = found))
      .catch(() => (tool = null));
    window.addEventListener("beforeunload", flush);
    return () => {
      reloadTicket++;
      openTicket++;
      window.removeEventListener("beforeunload", flush);
      writeResult();
      flush();
      queueMicrotask(clearConflictScans);
    };
  });

  const picked = $derived(current ? (choices.get(current) ?? []) : []);
  const asText = $derived(current ? (texts.get(current) ?? null) : null);
  const conflicts = $derived((file?.chunks ?? []).filter((c): c is Conflict => c.kind === "conflict"));
  const open_ = $derived(asText ? openMarkers(asText.text) : picked.filter(unresolved).length);
  const stray = $derived(asText?.stray ?? 0);
  const lineByLine = $derived(!!file && file.chunks.length > 0);
  const kind = $derived(file ? kindOf(file, labelOf) : null);
  const showBase = $derived(prefs.get("oxbow.conflicts.showBase") && !!file?.base && lineByLine);

  /** Apply Non-Conflicting Changes in every conflicted file not being written as text. */
  let applying = $state(false);
  export async function applyAll() {
    if (!scope.isActive() || applying || reviewing || saving || !step) return;
    applying = true;
    try {
      let count = 0;
      let files = 0;
      let ready = 0;
      const ticket = reloadTicket;
      const operation = step;
      for (const path of conflicted) {
        if (texts.has(path)) continue;
        const f = path === current && file?.path === path ? file : await api.conflictFile(path);
        if (operation !== step || ticket !== reloadTicket || saving) return;
        if (!conflicted.includes(path) || texts.has(path) || f.path !== path) continue;
        // Decisions made for other versions of the file are the file's own to sort out on opening.
        const was = stages.get(path);
        if (was !== undefined && was !== f.stages) continue;
        // An unopened working result may already hold external edits or rerere's resolution.
        // Only replace it once the user explicitly chose to work from the index sides.
        if (f.worktree == null || (was === undefined && !pristine(f.chunks, f.worktree, f.openEnd))) continue;
        const count_ = f.chunks.filter((c) => c.kind === "conflict").length;
        if (!count_) continue;
        stages.set(path, f.stages);
        const start = choices.get(path)?.length === count_ ? choices.get(path)! : Array<Decision>(count_).fill(null);
        const { decisions, merged: n } = mergeSimple(f.chunks, start);
        if (!n) continue;
        choices = new Map(choices).set(path, decisions);
        results.set(path, resultOf(f, decisions, null, sides));
        count += n;
        files++;
        if (!decisions.some(unresolved)) ready++;
      }
      if (!count) confirm.say("No selected conflict can be merged automatically. Working results are kept; choose Choose from Sides in a file to work from its index versions.", "info");
      else
        confirm.say(
          `Merged ${count} ${count === 1 ? "conflict" : "conflicts"} in ${files} ${files === 1 ? "file" : "files"}, where the sides changed different lines.${ready ? ` ${ready} ${ready === 1 ? "file is" : "files are"} ready to mark resolved.` : ""}`,
          "done",
        );
    } catch (err) {
      confirm.fail(err);
    } finally {
      applying = false;
    }
  }

  /** How many conflicts of `path` Oxbow merged, for the list of files. */
  const mergedIn = (path: string) => mergedCount({ choices, merged }, path);

  function startText() {
    reviewKey = "";
    flushEditors();
    if (!current || !file?.text || !lineByLine) return;
    const text = asText?.text ?? fileText(file.chunks, picked, sides, showBase, file);
    texts = new Map(texts).set(current, { text, start: text, stray: strayMarkers(text, file.chunks), edits: asText?.edits, plain: true });
    at = -1;
  }

  function stopText() {
    textBox?.flush();
    if (!asText) return;
    if (!leaving && (asText.text !== asText.start || (!asText.plain && asText.text === file?.worktree))) {
      leaving = true;
      return;
    }
    dropText();
  }

  function dropText() {
    if (!current) return;
    // Visiting Edit as Text without editing must not replace Previous draft.
    if (asText && (!asText.plain || asText.text !== asText.start))
      old = new Map(old).set(current, { path: current, result: asText.text, savedAt: Date.now() });
    const next = new Map(texts);
    if (asText?.edits && file && rows) {
      const text = documentText(rows, { choices: picked, edits: asText.edits }, sides, file);
      next.set(current, { text, start: file.worktree ?? "", edits: asText.edits, stray: strayMarkers(text, file.chunks) });
    } else next.delete(current);
    texts = next;
    leaving = false;
    at = -1;
  }

  function typedText(value: string) {
    if (saving || !current || !asText || !file) return;
    texts = new Map(texts).set(current, { ...asText, text: value, stray: strayMarkers(value, file.chunks) });
  }

  export function stepConflict(by: 1 | -1) {
    if (!scope.isActive() || saving) return false;
    return reviewing ? (reviewPanel?.move(by) ?? false) : (grid?.move(by) ?? false);
  }

  export function focusFind() {
    if (drawer) closeDrawer();
    if (!reviewing) grid?.focusFind();
  }

  export function canStepFind() {
    return !reviewing && (grid?.canStepFind() ?? false);
  }

  export function stepFind(by: 1 | -1) {
    if (!reviewing) grid?.stepFind(by);
  }

  function moveText(by: 1 | -1, index?: number) {
    if (!asText) return false;
    const marks = markerStarts(asText.text);
    if (!marks.length) return false;
    at = index ?? (at < 0 || at >= marks.length ? (by > 0 ? 0 : marks.length - 1) : stepIndex(at, by, marks.length));
    textBox?.showLine(marks[at]);
    return true;
  }

  /** Digits of the longest line number, on either side or in the result. */
  const digits = $derived.by(() => {
    if (!file) return 3;
    let lines = 0;
    let room = 0;
    for (const chunk of file.chunks) {
      if (chunk.kind === "same") lines += chunk.lines.length;
      else room += Math.max(chunk.base.length, chunk.ours.length + chunk.theirs.length);
    }
    return String(lines + room).length;
  });

  /** Where each chunk starts in the result. */
  const starts = $derived(file ? resultStarts(file.chunks, picked, sides) : []);

  const syntaxStages = ["base", "ours", "theirs"] as const;
  type Stage = typeof syntaxStages[number];
  type IndexedSource = NonNullable<ReturnType<typeof indexedSyntaxText>>;

  function syntaxLayer(path: string, source: IndexedSource, theme: string, delay = 0, inherit?: SyntaxCheckpoint, onSettled?: () => void) {
    // Create signals before the first CodeMirror paint effect reads them.
    // The first reader of a block must also get the worker's later update.
    const slots = Array.from({ length: syntaxBlockOf(source.lines) + 1 }, () => reactiveSlot<Uint32Array>());
    const viewport = syntaxViewport(path, source, (block) => {
      const current = slots[block];
      if (current) current.value = viewport.ranges(block);
    }, { delay, inherit, onSettled, theme });
    return {
      source,
      viewport,
      ranges(block: number) {
        return slots[block]?.value ?? viewport.ranges(block);
      },
    };
  }
  type SyntaxLayer = ReturnType<typeof syntaxLayer>;
  // Keep the text and alignment independent of the active tab's syntax workers.
  let stageSources = $state.raw<Partial<Record<Stage, ConflictSource>>>({});
  type SideLoad = { key: string; snapshot: ConflictFile; requested: Set<Stage>; alive: boolean };
  let loadedKey = $state("");
  let baseLoaded = $state(false);
  let sideLoad = $state.raw<SideLoad>();
  let highlightedSides = $state.raw<Partial<Record<Stage, SyntaxLayer>>>({});
  const syntaxKey = $derived(file ? step + "\0" + file.path + "\0" + file.stages : "");
  const syntaxPathFor = (file: ConflictFile, stage: Stage) =>
    file.renamed && file.renamed.side !== stage ? file.renamed.from : file.path;

  async function loadSides(load: SideLoad, withBase: boolean) {
    const { snapshot, requested } = load;
    const wanted: [boolean, boolean, boolean] = [false, false, false];
    syntaxStages.forEach((stage, i) => {
      if ((stage === "base" && !withBase) || !snapshot[stage] || requested.has(stage)) return;
      wanted[i] = true;
      requested.add(stage);
    });
    if (!wanted.includes(true)) return;
    try {
      const sources = await api.conflictSyntax(snapshot.path, snapshot.stages, wanted);
      if (!load.alive) return;
      const next = { ...highlightedSides };
      const texts = { ...stageSources };
      const theme = diffSyntaxTheme();
      syntaxStages.forEach((stage, i) => {
        const data = sources[i];
        const source = data && indexedSyntaxText(data.text);
        if (source && data) {
          texts[stage] = data;
          next[stage] = syntaxLayer(syntaxPathFor(snapshot, stage), source, theme);
        }
      });
      stageSources = texts;
      highlightedSides = next;
    } catch {
      // A newer conflict or an unreadable source leaves its text available.
    } finally {
      if (load.alive && wanted[0]) baseLoaded = true;
      if (load.alive && (wanted[1] || wanted[2])) loadedKey = load.key;
    }
  }

  $effect(() => {
    syntaxKey;
    return () => {
      loadedKey = "";
      baseLoaded = false;
      stageSources = {};
    };
  });

  $effect(() => {
    const key = syntaxKey;
    const snapshot = untrack(() => file);
    if (!scope.isActive() || !key || !snapshot || !snapshot.text || snapshot.binary || snapshot.link) return;
    if (!snapshot.chunks.length && !(snapshot.base && snapshot.ours!==snapshot.theirs)) return;
    const load: SideLoad = { key, snapshot, requested: new Set(), alive: true };
    sideLoad = load;
    void loadSides(load, untrack(() => showBase || (snapshot.ours !== snapshot.theirs && picked[0] === "base")));
    return () => {
      load.alive = false;
      for (const stage of Object.values(highlightedSides)) stage.viewport.dispose();
      highlightedSides = {};
      sideLoad = undefined;
    };
  });

  $effect(() => {
    const load = sideLoad;
    if (showBase && load?.key === syntaxKey) void loadSides(load, true);
  });

  function sideRanges(syntax: SyntaxLayer | undefined, number: number, shown: string): readonly CodeRange[] {
    const ranges = syntax?.ranges(syntaxBlockOf(number));
    return syntax && ranges ? lineSyntaxRanges(syntax.source, ranges, number, shown, true) : EMPTY_RANGES;
  }

  type ResultSyntax = SyntaxLayer & { key: string; starts: number[]; choices: Decision[]; edited: boolean; left: ConflictSide };
  let resultCode = $state.raw<ResultSyntax>();
  let previousResult = $state.raw<Pick<ResultSyntax, "key" | "source" | "starts"> & { ranges: SyntaxLayer["ranges"] }>();
  const showResultCode = $derived(!asText || (!!asText.edits && !asText.plain));
  $effect(() => {
    const key = syntaxKey;
    const choices = picked;
    const order = sides;
    const first = starts;
    const snapshot = untrack(() => file);
    const current = untrack(() => resultCode);
    const edited = asText && asText.edits && !asText.plain ? asText.edits : null;
    const layout = edited ? rows : null;
    const enabled = scope.isActive() && showResultCode;
    let inherit: SyntaxCheckpoint | undefined;
    if (current) {
      if (!edited && !current.edited && enabled && snapshot && current.key === key && current.left === order.left) {
        let conflict = 0;
        const changed = snapshot.chunks.findIndex((chunk) => {
          if (chunk.kind === "same") return false;
          const index = conflict++;
          return current.choices[index] !== choices[index];
        });
        if (changed === -1) return;
        inherit = current.viewport.checkpoint(syntaxBlockOf(current.starts[changed]));
      }
      const ranges = enabled ? current.viewport.snapshot() : undefined;
      if (ranges && current.key === key) previousResult = { key, ranges, source: current.source, starts: current.starts };
      current.viewport.dispose();
    }
    if (untrack(() => previousResult?.key) !== key) previousResult = undefined;
    if (!snapshot || !enabled || !syntaxLanguage(snapshot.path)) {
      resultCode = undefined;
      previousResult = undefined;
      return;
    }
    let conflict = 0;
    const source = layout && edited
      ? indexedSyntaxLines(layout.map((row, i) => row.k === null
        ? edited[i] ?? row.result
        : linesOf({ kind: "conflict", ...row }, choices[row.k], order) ?? []))
      : indexedSyntaxLines(snapshot.chunks.map((chunk) =>
        chunk.kind === "same" ? chunk.lines : linesOf(chunk, choices[conflict++] ?? null, order) ?? []));
    if (!source) {
      resultCode = undefined;
      previousResult = undefined;
      return;
    }
    const releasePrevious = () => {
      if (!previousResult) return;
      // The columns register their requests during the same render.
      void tick().then(() => {
        if (resultCode === next && next.viewport.settled()) previousResult = undefined;
      });
    };
    const next: ResultSyntax = {
      ...syntaxLayer(snapshot.path, source, untrack(diffSyntaxTheme), current ? 140 : 0, inherit, releasePrevious),
      key, starts: first, choices, edited: !!edited, left: order.left,
    };
    resultCode = next;
    releasePrevious();
  });

  $effect(() => {
    const theme = diffSyntaxTheme();
    untrack(() => {
      previousResult = undefined;
      for (const side of Object.values(highlightedSides)) side.viewport.setTheme(theme);
      resultCode?.viewport.setTheme(theme);
    });
  });

  onDestroy(() => {
    resultCode?.viewport.dispose();
    previousResult = undefined;
  });

  function resultRanges(text: string, chunk: number, offset: number) {
    const live = resultCode;
    if (live?.key === syntaxKey) {
      const line = live.starts[chunk] + offset;
      const ranges = live.ranges(syntaxBlockOf(line));
      if (ranges) return lineSyntaxRanges(live.source, ranges, line, text);
    }
    const previous = previousResult;
    if (previous?.key === syntaxKey) {
      const line = previous.starts[chunk] + offset;
      if (line >= (previous.starts[chunk + 1] ?? previous.source.lines + 1)) return EMPTY_RANGES;
      const ranges = previous.ranges(syntaxBlockOf(line));
      if (ranges) return lineSyntaxRanges(previous.source, ranges, line, text);
    }
    return EMPTY_RANGES;
  }

  /** Tints of the text: git's markers orange, each side's lines in its branch color. */
  const roles = $derived(asText ? markerRoles(asText.text) : []);
  const textTint = (i: number, line: string) => {
    const role = roles[i];
    // What is left of a block shows orange too, while the text has some.
    return role === "marker" || (role === null && stray > 0 && markOf(line))
      ? "var(--orange-soft)"
      : role === "left"
        ? tint(leftColor, "soft")
        : role === "right"
          ? tint(rightColor, "soft")
          : role === "base"
            ? "var(--field)"
            : undefined;
  };

  const conflictsIn = (path: string) => {
    if (texts.has(path)) return openMarkers(texts.get(path)!.text);
    const list = choices.get(path);
    // No conflicts line by line: the file is taken whole from one side.
    return list?.length ? list.filter(unresolved).length : null;
  };

  let grid = $state<ReturnType<typeof ConflictGrid>>();
  let gridBase = $state(false);
  const deleted = $derived<ConflictSide | null>(file && file.base && file.ours !== file.theirs ? (file.ours ? "theirs" : "ours") : null);
  const mapped = $derived.by(() => {
    if (deleted && file) {
      const kept = stageSources[deleted === "ours" ? "theirs" : "ours"];
      if (!kept || (picked[0] === "base" && !stageSources.base)) return null;
      const row = deletionRow(deleted, kept.text, stageSources.base?.text ?? "", file.worktree);
      return row ? [row] : null;
    }
    const { ours, theirs } = stageSources;
    if (!file || file.worktree == null || !ours || !theirs || !file.text) return null;
    return buildConflictRows(file.chunks, ours, theirs);
  });
  const loadingSides = $derived(file?.text && (lineByLine || deleted) && loadedKey !== syntaxKey);
  const rows = $derived(mapped ?? (file && lineByLine ? partialRows(file.chunks) : null));
  const baseLines = $derived(deleted ? [1] : file && stageSources.base ? baseNumbers(file.chunks, stageSources.base) : []);
  const head = $derived(history.rows.find((row) => row.id === history.head.commit));
  const gridReady = $derived(
    rows &&
      file &&
      (!asText || (!asText.plain && asText.edits && documentText(rows, { choices: picked, edits: asText.edits }, sides, file) === asText.text)),
  );
  function loadBase() {
    const load = sideLoad;
    if (load?.key === syntaxKey) void loadSides(load, true);
  }
  $effect(() => {
    if (gridBase) loadBase();
  });

  function changeGrid(state: Snapshot) {
    if (saving || !current || !file || !rows) return;
    choices = new Map(choices).set(current, state.choices);
    const next = new Map(texts);
    const complete = !state.choices.some(unresolved);
    const markers = complete && state.choices.some((d) => typeof d === "object" && d?.lines.some((line) => markOf(line)));
    if (markers || Object.keys(state.edits).length) {
      const text = documentText(rows, state, sides, file);
      const plain = complete && openMarkers(text) > 0;
      next.set(current, { text, start: file.worktree ?? "", stray: strayMarkers(text, file.chunks), edits: state.edits, plain });
      if (plain) confirm.say("Check the conflict markers before staging.", "info");
    } else next.delete(current);
    texts = next;
  }

  // Each editor requests syntax only for its visible range.
  function drawGrid(side: ConflictSide | "result", from: number, length: number) {
    const syntax = side === "result" ? resultCode : highlightedSides[side];
    if (!syntax || !length) return;
    const blocks: number[] = [];
    for (let b = syntaxBlockOf(from); b <= syntaxBlockOf(from + length - 1); b++) blocks.push(b);
    return untrack(() => syntax.viewport.draw(blocks));
  }

  function gridInk(side: ConflictSide | "result", n: number, line: string) {
    if (side !== "result") return sideRanges(highlightedSides[side], n, line);
    if (!resultCode || resultCode.edited) return sideRanges(resultCode, n, line);
    // Match the same chunk in the previous syntax snapshot while new ranges load.
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= n) lo = mid;
      else hi = mid;
    }
    return resultRanges(line, lo, n - starts[lo]);
  }

  function markResolved() {
    flushEditors();
    if (!current || !file || waiting || saving || loadingSides || (gridReady ? picked.some(unresolved) : open_)) return;
    if (gridReady && deleted && picked[0] !== "base") {
      if (picked[0] === "left" || picked[0] === "right") takeFile(sides[picked[0]]);
      return;
    }
    if (gridReady && asText && (open_ || stray)) {
      startText();
      confirm.say("Check the conflict markers before staging.", "info");
      return;
    }
    if (!asText && gridReady && !deleted) {
      const text = resultOf(file, picked, null, sides);
      if (openMarkers(text) || strayMarkers(text, file.chunks)) {
        startText();
        confirm.say("Check the conflict markers before staging.", "info");
        return;
      }
    }
    const name = splitPath(current).name;
    const request = {
      title: `Save and stage ${name}?`,
      icon: "stage",
      button: "Save and Stage",
      status: `Resolving ${name}…`,
      done: `${name} is resolved.`,
    } as const;
    if (asText?.text === file.worktree && !stray) {
      markWorking(true);
      return;
    }
    if (asText) {
      void save({
        ...request,
        body: ["Oxbow writes the text you edited into ", { code: current }, ". Then git stages the file, which marks the conflict resolved."],
        ...(stray
          ? {
              title: `Mark ${name} as resolved with markers left in it?`,
              button: "Mark Resolved Anyway",
              danger: true,
              always: true,
              warning: {
                title: `${stray} ${stray === 1 ? "line looks" : "lines look"} like what is left of a conflict`,
                body: [
                  "A conflict marker (",
                  { code: "<<<<<<<" },
                  ", ",
                  { code: "=======" },
                  " or ",
                  { code: ">>>>>>>" },
                  ") is still in the text without the rest of its block. Those lines would be committed as they are.",
                ],
              },
            }
          : {}),
        action: { kind: "resolve", path: current, picks: [], text: asText.text, stages: file.stages },
      });
      return;
    }
    const list = picked as Exclude<Decision, null>[];
    const words = list.map((c) => {
      if (c === "base") return "the common ancestor";
      if (isMerged(c)) return "both changes merged";
      if (c === "both" || (typeof c === "object" && c.order)) return "both sides";
      if (typeof c === "object") return c.combined ? "combined changes" : "your result";
      return c === "left" ? leftLabel : rightLabel;
    });
    const same = words.every((w) => w === words[0]);
    void save({
      ...request,
      body: [
        "Oxbow writes your choices into ",
        { code: current },
        same && words.length > 1 ? `: ${words[0]} in all ${words.length} conflicts. ` : ". ",
        "Then git stages the file, which marks the conflict resolved.",
      ],
      action: { kind: "resolve", path: current, picks: list.map((d, i) => toResolution(d, sides, conflicts[i])), stages: file.stages },
    });
  }

  /** Git stages an external result verbatim, including binary files and deletions. */
  function markWorking(fromEditor = false) {
    if (!current || !file || file.link || waiting) return;
    const name = splitPath(current).name;
    void save({
      title: fromEditor ? `Save and stage ${name}?` : `Mark ${name} as resolved?`,
      body: ["Review the working result of ", { code: current }, ". Git stages the current file or its deletion without rewriting it. The absence of conflict markers does not prove the result is correct."],
      icon: "stage",
      button: fromEditor ? "Save and Stage" : "Mark Resolved",
      status: `Resolving ${name}…`,
      done: `${name} is resolved.`,
      action: { kind: "resolveWorking", path: current, stages: file.stages },
    });
  }

  /** One side's whole file, for files that can't be merged line by line. */
  function takeFile(side: ConflictSide) {
    if (!current || !file || waiting) return;
    const name = splitPath(current).name;
    const label = labelOf(side);
    const exists = side === "ours" ? file.ours : file.theirs;
    void save({
      title: exists ? `Use ${label}’s ${name}?` : `Delete ${name}, as on ${label}?`,
      body: exists
        ? ["The whole file comes from ", { branch: label, color: side === leftSide ? leftColor : rightColor }, "; the other side’s changes to it are dropped."]
        : [{ branch: label, color: side === leftSide ? leftColor : rightColor }, " deleted ", { code: current }, ". Taking that side deletes it here too."],
      icon: exists ? "stage" : "discard",
      danger: !exists,
      button: exists ? `Use ${label}’s Version` : "Delete File",
      status: `Resolving ${name}…`,
      done: `${name} is resolved.`,
      action: { kind: "takeFile", path: current, side, stages: file.stages },
    });
  }

  /** Why the open file can't be merged line by line. */
  const wholeOnly = $derived.by(() => {
    if (!file) return null;
    if (file.text && file.worktree == null)
      return "The working file is missing or isn’t readable as text. Review it before staging or explicitly choose a whole version.";
    if (file.binary) return "This is a binary file. Review the working result in your editor and mark it resolved, or use a side’s version.";
    if (file.link) return "This is a symbolic link or a submodule, so it can’t be merged line by line. Pick one side’s version.";
    if (!file.text) return "This file isn’t UTF-8. Review the working file or choose a whole version.";
    if (lineByLine || (deleted && mapped)) return null;
    if (!file.ours || !file.theirs) {
      const gone = !file.ours ? labelOf("ours") : labelOf("theirs");
      const kept = !file.ours ? labelOf("theirs") : labelOf("ours");
      return `${gone} deleted this file, while ${kept} changed it. Review and stage the working result, use ${kept}’s version, or delete it.`;
    }
    return "Git can’t show this conflict line by line. Review and stage the working result, or use a side’s version.";
  });

  /** Why the merge tool can't open the file, or null when it can. */
  const toolWhy = $derived.by(() => {
    if (tool === undefined) return "Looking for the merge tool…";
    if (!tool) return "No merge tool is set. Set one with: git config --global merge.tool <name>";
    if (tool.terminal) return `${tool.name} runs in a terminal. Set merge.guitool to an app with a window.`;
    if (!file || !lineByLine) return "A merge tool needs both sides’ text of the file.";
    if (waiting && waiting !== current) return `${splitPath(waiting).name} is still open in ${tool.label}.`;
    return null;
  });
  const toolLabel = $derived(tool && !tool.terminal ? tool.label : "Merge Tool");

  /** Open the file in the merge tool; git waits for it to quit, then the screen reloads. */
  async function openTool() {
    if (!current || !tool || toolWhy || waiting) return;
    flushEditors();
    const path = current;
    const expected = file!.stages;
    const name = splitPath(path).name;
    waiting = path;
    try {
      await draftSaves.flush();
      const done = await api.openMergeTool(path, expected);
      confirm.say(done ? `${name} is resolved in ${tool.label}.` : `${tool.label} closed. ${name} still has conflicts.`, done ? "done" : "info");
    } catch (err) {
      confirm.fail(err);
    } finally {
      waiting = null;
      refresh();
      await reload();
    }
  }

  const textWhy = $derived(file && !file.text ? "This file isn’t UTF-8 text, so it can’t be typed in here. Pick sides, or use the merge tool." : null);

  const oldDraft = $derived(current ? (old.get(current) ?? null) : null);
  const oldWhen = $derived(oldDraft ? since(oldDraft.savedAt) : "");
  /** Why the old draft can't become the text to edit, or null when it can. */
  const useWhy = $derived.by(() => {
    if (textWhy) return textWhy;
    if (!lineByLine) return "This conflict can only be resolved with a whole version.";
    if (asText && asText.text !== asText.start) return "Leave Edit as Text first: the text you typed would be replaced";
    return null;
  });

  /** Edit the old draft's text as the file's result, from where it was left. */
  function useOld() {
    flushEditors();
    if (!current || !file || !oldDraft || useWhy || wholeOnly) return;
    textSession++;
    leaving = false;
    at = -1;
    // Started from the file as it is, so leaving the text asks first.
    const start = fileText(file.chunks, picked, sides, showBase, file);
    texts = new Map(texts).set(current, { text: oldDraft.result, start, stray: strayMarkers(oldDraft.result, file.chunks) });
    dropOld();
  }

  function dropOld() {
    if (!current) return;
    const next = new Map(old);
    next.delete(current);
    old = next;
    comparing = false;
  }

  let reviewKey = $state("");
  let reviewPanel = $state<ReturnType<typeof ConflictReview>>();
  let reviewButton = $state<HTMLButtonElement>();
  export function footerHeight() {
    return (reviewing ? reviewPanel : grid)?.footerHeight() ?? 0;
  }
  const reviewing = $derived(!!reviewKey && reviewKey === syntaxKey && !wholeOnly);
  const reviewData = $derived(reviewing && file && rows
    ? reviewDraft(rows, { choices: picked, edits: asText?.edits ?? {} }, sides, file, asText?.text, !gridReady)
    : null);

  function reviewResult() {
    flushEditors();
    gridBase = false;
    reviewKey = syntaxKey;
  }

  async function backToEditor() {
    reviewKey = "";
    await tick();
    reviewButton?.focus({ preventScroll: true });
  }

  const stageRoles = $derived<[string, string]>([
    op.kind === "rebase" ? "Upstream" : "Current",
    {merge:"Incoming", rebase:"Your commit", cherryPick:"Picked commit", revert:"Revert", stashApply:"Stash", squash:"Squash", am:"Patch"}[op.kind],
  ]);
  const notes = $derived(op.kind === "merge"
    ? [head ? shortId(head.id) + " · " + head.summary : rightNote, op.commit ? shortId(op.commit.id) + " · " + op.commit.summary : leftNote]
    : sides.left === "ours" ? [leftNote, rightNote] : [rightNote, leftNote]);
</script>

{#snippet reviewText(search: ColumnSearch | undefined)}
  {#if file && asText}
    {#key textSession}
      <EditBox {search} path={file.path} value={asText.text} syntaxText={maskConflictMarkers} tintOf={textTint}
        label="Result of {file.path}" immediate onedit={typedText} bind:this={textBox} />
    {/key}
  {/if}
{/snippet}

{#snippet wholeFile(side: ConflictSide | "result")}
  {#if file}
    <div class="version">
      {#if side === "result"}
        <span>{wholeOnly}</span>
        {#if !file.link}<button class="button small" disabled={saving || !!waiting} onclick={() => markWorking()}>Mark Working File Resolved</button>{/if}
      {:else}
        <button class="button small" disabled={saving || !!waiting} onclick={() => takeFile(side)}>
          {file[side] ? "Use " + labelOf(side) + "’s Version" : "Delete File"}
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

<svelte:window onkeydowncapture={previewKeys}/>
<div class="conflicts">
  {#if drawer}<button class="shade" aria-label="Close files" onclick={closeDrawer}></button>{/if}
  <aside class="files" class:drawer class:hidden={!filesVisible} aria-label="Conflicted files">
    <div class="ghead">
      <span>Conflicts</span>
      {#if step}<span class="count">{resolved.length} of {seen.length} {seen.length === 1 ? "file" : "files"} resolved</span>{/if}
    </div>
    <div class="track"><span class="fill" style:width="{seen.length ? (resolved.length / seen.length) * 100 : 0}%"></span></div>
    {#if step && conflicted.length}
      <button class="button small apply-all" disabled={applying || reviewing || saving} data-tooltip="In every conflicted file, merge the conflicts where the sides changed different lines; the others stay for you" onclick={applyAll}>
        {applying ? "Merging…" : "Apply Non-Conflicting Changes"}
      </button>
    {/if}
    {#key step}
      <FileListPane variant="conflicts" title="Files" {groups} color={rightColor} selected={current}
        loading={!step ? "Reading files…" : undefined} onOpen={entry => selectFile(entry.path)}>
        {#snippet metadata(entry, group)}
          {const path = $derived(entry.path)}
          {const merged = $derived(mergedIn(path))}
          {const left = $derived(!conflicted.includes(path) ? 0 : conflictsIn(path))}
          {const strays = $derived(texts.get(path)?.stray ?? 0)}
          {const note = $derived(!conflicted.includes(path) ? (group.label === "Resolved" ? "Resolved · staged" : group.label) : conflictNote(path, left, strays))}
          {const text = $derived([note, !group.disabled && old.has(path) && "old draft", merged && `${merged} merged by Oxbow`].filter(Boolean).join(" · "))}
          {const ready = $derived(group.disabled || left === 0 && !strays)}
          <span class="sub ellipsis" class:green={ready} class:orange={!ready} data-tooltip={text}>{text}</span>
        {/snippet}
      </FileListPane>
    {/key}
    {#if op.kind === "rebase"}<div class="tip"><TipCard id="rebaseConflict" /></div>{/if}
    <p class="hint">
      {#if op.kind === "stashApply"}
        Nothing here is final until you finish. Undo Apply takes back what the stash brought and keeps the stash.
      {:else if op.kind === "am"}
        Nothing here is final until you continue. Abort takes back every patch of this run: {op.branch ?? "HEAD"} goes back to before them.
      {:else}
        {op.kind === "merge" || op.kind === "squash" ? "Commit" : "Continue"} to finish the operation. Abort abandons the {op.kind === "cherryPick" ? "cherry-pick" : op.kind}.
      {/if}
      Your choices are kept as a draft until then, even if Oxbow quits. Git’s rerere records are not rewound.
    </p>
  </aside>

  <div class="work" style:--digits={digits}>
    {#if error}
      <p class="empty error">{error}</p>
    {:else if !step}
      <!-- Reading the files and the draft. -->
    {:else if !current}
      <div class="empty">
        <span class="big"><LucideIcon name="check" size={28} /></span>
        <span class="title">Every conflict is resolved</span>
        <span>{op.kind === "merge" || op.kind === "squash" ? "Commit the merge" : op.kind === "stashApply" ? "Finish" : "Continue"} with the button in the banner above.</span>
      </div>
    {:else if preview}
      <div class="filebar">{preview.path} · Staged</div>
      <pre class="staged selectable">{preview.text ?? "File deleted"}</pre>
    {:else if loadingSides}
      <p class="empty">Reading conflict…</p>
    {:else if file}
      {#key syntaxKey}
        <!-- Keep the three editors and their selection, scroll and undo stack alive. -->
        <div class="editing" class:hidden={reviewing} inert={reviewing || saving}>
        {#if oldDraft}
          <div class="olddraft">
            Previous draft · {oldWhen}
            <button class="button small" onclick={() => comparing = !comparing}>{comparing ? "Close Comparison" : "Compare"}</button>
            {#if comparing}
              <button class="button small" disabled={!!useWhy || !!wholeOnly} data-tooltip={useWhy ?? undefined} onclick={useOld}>Use as Text</button>
              <button class="button small" onclick={dropOld}>Discard Draft</button>
            {/if}
          </div>
          {#if comparing}<pre class="staged selectable">{oldDraft.result || "Empty file"}</pre>{/if}
        {/if}
        {#if !mapped && lineByLine && !wholeOnly}
          <div class="olddraft">Full versions could not be aligned. Only conflict lines are shown on the sides.</div>
        {/if}
        {#if leaving}
          <div class="leaving">
            Start from the index sides? The current text stays available for comparison.
            <button class="button small" onclick={() => leaving = false}>Keep Editing</button>
            <button class="button small" onclick={dropText}>Choose from Sides</button>
          </div>
        {:else if !gridReady && asText && !wholeOnly}
          <div class="olddraft">Review the text in Result before staging. Choose from Sides keeps a copy for comparison.</div>
        {/if}
        {#if !toolWhy && tool}
          <div class="olddraft">Git stages the file if the tool succeeds and restores the prelaunch file on failure. Save a separate copy to keep unfinished edits.</div>
        {/if}
        <ConflictGrid bind:this={grid} rows={rows ?? []} path={file.path} stages={file.stages} {sides}
          colors={sides.left === "ours" ? [leftColor, rightColor] : [rightColor, leftColor]}
          {notes} roles={stageRoles} target={op.branch ?? op.oursLabel}
          reviewValue={asText?.text} review={!gridReady && asText && !wholeOnly ? reviewText : undefined}
          whole={wholeOnly ? wholeFile : undefined} countText={open_} textAt={at} {moveText}
          {picked} {deleted} edits={asText?.edits ?? {}} change={changeGrid} stage={markResolved} busy={saving || !!waiting}
          baseText={baseLoaded ? stageSources.base?.text ?? null : undefined}
          base={file.base} {loadBase} numbers={baseLines} bind:showBase={gridBase} ink={gridInk} draw={drawGrid}>
          {#snippet extras()}
            {#if draftNote?.kind === "failed"}<span class="orange" data-tooltip={draftNote.why}>Draft not saved</span>
            {:else if draftNote && hasWork(picked, asText)}<span class="saved">Draft saved</span>{/if}
            {#if !wholeOnly && !deleted}
              {#if gridReady}<button class="button small" onclick={startText}>Edit as Text</button>
              {:else if !leaving}<button class="button small" onclick={stopText}>Choose from Sides</button>{/if}
            {/if}
            {#if !toolWhy}<button class="button small" disabled={!!waiting} onclick={openTool}>Open in {toolLabel}</button>{/if}
            <span class="spacer"></span>
            {#if !wholeOnly && rows}
              <button bind:this={reviewButton} class="button small review-button" disabled={saving || !!waiting || applying}
                onclick={reviewResult}><LucideIcon name="file-diff" size={15}/>Review Result</button>
            {/if}
          {/snippet}
        </ConflictGrid>
        </div>
        {#if reviewData}
          <ConflictReview bind:this={reviewPanel} path={file.path} stages={file.stages} draft={reviewData}
            roles={stageRoles} ours={op.oursLabel} theirs={op.theirsLabel} target={op.branch ?? op.oursLabel}
            base={file.base} pending={gridReady ? picked.filter(unresolved).length : open_}
            stage={markResolved} back={backToEditor} busy={saving || !!waiting || applying} />
        {/if}
      {/key}
    {/if}
  </div>
</div>

<style>
  .staged {overflow:auto;white-space:pre-wrap;font:var(--code-size)/var(--code-line) var(--code-font);padding:12px}
  .files.hidden { display: none; }
  .files.drawer { position: absolute; inset: 0 auto 0 0; z-index: 6; box-shadow: var(--shadow-pop); }
  .shade { position: absolute; inset: 0; background: var(--dim); z-index: 5; border: 0; }
  /* No cards: the files on the graph's paper, the two sides and the result parted by hairlines. */
  .conflicts {
    position: relative;
    flex-grow: 1;
    display: flex;
    min-height: 0;
    border-top: 1px solid var(--sep);
  }
  .files {
    width: 260px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: var(--space-2) var(--space-2) var(--space-3);
    border-right: 1px solid var(--sep);
    background: var(--surface-graph);
  }
  .ghead {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: 6px 8px 6px;
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .count {
    font-weight: 400;
  }
  .track {
    margin: 0 8px 8px;
    height: 4px;
    border-radius: var(--radius-pill);
    background: var(--field);
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 4px;
    background: var(--green);
    transition: width 0.25s;
  }
  .sub {
    flex: none;
    max-width: 55%;
    font-size: var(--text-caption);
  }
  .orange {
    color: var(--orange);
  }
  .green {
    color: var(--green);
  }
  .apply-all {
    align-self: stretch;
    margin: 6px 4px 2px;
  }
  .tip {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
  }
  .tip:empty {
    display: none;
  }
  .hint {
    margin: 8px 0 0;
    padding: 10px 12px;
    border-radius: var(--radius-l);
    background: var(--field);
    font-size: var(--text-caption);
    line-height: 1.45;
    color: var(--text2);
  }
  .editing { display: contents; }
  .editing.hidden { display: none; }
  .review-button { white-space: nowrap; gap: 5px; }
  .work {
    container-type: inline-size;
    flex-basis: 0;
    /* Room for the longest line number, as a file may have 100,000 lines. */
    --gutter: max(36px, calc(var(--digits) * 1ch + 14px));
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spacer {
    flex-grow: 1;
  }
  .filebar {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 40px;
    flex-wrap: wrap;
    flex-shrink: 0;
    padding: 6px 10px 6px 14px;
    border-bottom: 1px solid var(--sep);
    background: var(--win);
    font-size: var(--text-small);
  }
  .version {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
    padding: 12px;
    gap: 12px;
    font: var(--text-small) var(--ui-font, system-ui);
  }
  .olddraft + .staged {max-height: 25%}
  .leaving {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    padding: 6px 10px 6px 14px;
    border-bottom: 1px solid var(--sep);
    background: var(--orange-soft);
    font-size: var(--text-small);
  }
  .olddraft {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    padding: 6px 10px 6px 14px;
    border-bottom: 1px solid var(--sep);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    font-size: var(--text-small);
  }
  .saved {
    color: var(--text2);
  }
  .empty {
    flex-grow: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: var(--text2);
    text-align: center;
    padding: 24px;
  }
  .empty .title {
    font-size: var(--text-heading);
    font-weight: 700;
    color: var(--text);
  }
  .empty .big {
    display: inline-flex;
    color: var(--green);
  }
  .error {
    color: var(--red);
  }
</style>
