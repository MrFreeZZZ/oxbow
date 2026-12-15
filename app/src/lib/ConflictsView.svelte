<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // The Conflicts screen: conflicted files on the left; for the open file, both sides on top
  // (named by branch, never "ours" and "theirs"), with the version they started from when asked,
  // and the actual working result underneath, including rerere and partial external edits.
  // The user can instead choose index sides, both, or lines typed by hand, or edit the whole
  // result as text, before marking it resolved. A conflict whose
  // sides changed different lines merges with one click, and Apply Non-Conflicting Changes merges
  // every such conflict of a file or of all files; what Oxbow merged stays marked until the step
  // is over. All of it is saved
  // as a draft as the user goes (lib/drafts.ts), so quitting Oxbow keeps it. Long files are drawn
  // in blocks near the screen, like a long diff, so a file of 100,000 lines opens and answers as
  // fast as a short one.

  import { useRepoScope } from "./repoScope";
  import { reactiveSlot } from "./syntaxSlot.svelte";
  import TipCard from "./TipCard.svelte";
  import EditBox from "./EditBox.svelte";
  import Lazy, { BLOCK } from "./Lazy.svelte";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { type Request } from "./confirm.svelte";
  import { diffSyntaxTheme, prefs } from "./prefs.svelte";
  import { syntaxClass } from "./syntaxPaint";
  import { EMPTY_RANGES, SYNTAX_BLOCK_LINES, syntaxLanguage, type CodeRange, type SyntaxCheckpoint } from "./browseCodeSyntax";
  import { indexedSyntaxLines, indexedSyntaxText, lineSyntaxRanges, syntaxBlockOf, syntaxViewport } from "./syntaxViewport";
  import { paintWithSyntax } from "./syntax";
  import { hasWork, makeDraft, mergedCount, readDraft, takeDraft, type Draft, type DraftState, type DraftText, type OldDraft } from "./drafts";
  import {
    conflictSteps,
    clearConflictScans,
    joinLines,
    KEPT_CONFLICTS,
    kindOf,
    linesOf,
    markOf,
    maskConflictMarkers,
    fileText,
    isMerged,
    mergeConflict,
    mergeSimple,
    markerRoles,
    markerStarts,
    openMarkers,
    resultBlocks,
    resultOf,
    resultStarts,
    sideBlocks,
    sideItems,
    splitLines,
    stepIndex,
    strayMarkers,
    toResolution,
    workingText,
    type Choice,
    type Decision,
    type SideItem,
    type Block,
    type Piece,
    type ResultBlock,
    type Sides,
  } from "./conflicts";
  import type { Chunk, ConflictFile, ConflictSide, History, MergeTool, Operation, WorkingTree } from "./types";
  import { NO_BRANCH_COLOR, plate, relativeTime, shortId, splitPath, tint } from "./format";

  const scope = useRepoScope();
  const { kept } = scope;
  const { api, draftSaves, confirm } = scope;

  let {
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
    history: History;
    op: Operation;
    colorOf: (name: string) => number;
    /** Goes up on every reload, so the lists reload too. */
    version: number;
    run: (request: Request) => void;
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
  /** What saving the draft last came to, shown apart from Mark Resolved. */
  let draftNote = $state<{ kind: "saved"; at: number } | { kind: "failed"; why: string } | null>(null);
  /** The working folder the screen was opened for, read once: `folder` follows the window's
   *  repository, and a save that runs after it opened another must still go to this one. */
  const home = untrack(() => folder);
  /** The operation, its commit, and the commit checked out, that the decisions belong to. */
  let step = $state("");
  /** The conflict last stepped to in the open file; -1 before the first step. */
  let at = $state(-1);
  /** The conflict stepped to, drawn in every pane however far it is from the screen. */
  let reach = $state<number | null>(null);
  /** A conflict just turned into lines to type: its box takes the focus. */
  let fresh = $state<number | null>(null);
  /** Leaving the text asks first, as typed text would be dropped. */
  let leaving = $state(false);
  /** The merge tool git opens; undefined until known. */
  let tool = $state<MergeTool | null | undefined>(undefined);
  /** The file open in the merge tool. */
  let waiting = $state<string | null>(null);
  let reloadTicket = 0;
  let openTicket = 0;
  let work = $state<HTMLElement>();
  let textBox = $state<ReturnType<typeof EditBox>>();
  const inlineBoxes: (ReturnType<typeof EditBox> | undefined)[] = [];

  function flushEditors() {
    textBox?.flush();
    for (const box of inlineBoxes) box?.flush();
  }

  // On top the side being brought in, on the right of it the user's own work.
  const leftSide = $derived<ConflictSide>(op.yours === "ours" ? "theirs" : "ours");
  const rightSide = $derived<ConflictSide>(op.yours);
  const labelOf = (side: ConflictSide) => (side === "ours" ? op.oursLabel : op.theirsLabel);
  const leftLabel = $derived(labelOf(leftSide));
  const rightLabel = $derived(labelOf(rightSide));
  const sides = $derived<Sides>({ left: leftSide, right: rightSide, leftLabel, rightLabel });
  const isRef = (name: string) => history.refs.some((r) => r.name === name);
  const leftColor = $derived(isRef(leftLabel) ? colorOf(leftLabel) : NO_BRANCH_COLOR);
  const rightColor = $derived(op.branch ? colorOf(op.branch) : NO_BRANCH_COLOR);
  const colorFor = (c: Choice) => (c === "left" ? leftColor : rightColor);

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
  const resolved = $derived(seen.filter((p) => !conflicted.includes(p)));
  const automatic = $derived((tree?.staged ?? []).map((f) => f.path).filter((p) => !seen.includes(p)));

  async function reload() {
    const ticket = ++reloadTicket;
    flushEditors();
    try {
      const next = await api.workingTree();
      if (ticket !== reloadTicket) return;
      tree = next;
      error = null;
      const key = `${op.kind}:${op.commit?.id ?? ""}:${history.head.commit ?? ""}`;
      const paths = next.conflicted.map((f) => f.path);
      if (key !== step) {
        // Back on the screen in the same step: the decisions are still there. Otherwise they
        // come from the draft on disk, as after Oxbow was quit.
        const saved = kept.get<Saved>(KEPT_CONFLICTS);
        const draft = saved?.step === key ? null : await loadDraft();
        if (ticket !== reloadTicket) return;
        const state = saved?.step === key ? { ...saved, seen: [...saved.seen, ...paths.filter((p) => !saved.seen.includes(p))] } : takeDraft(draft, key, paths);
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
      if (!current || !paths.includes(current)) current = paths[0] ?? null;
      await open(current, true);
    } catch (err) {
      if (ticket === reloadTicket) error = String(err);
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
      if (path !== current) inlineBoxes.length = 0;
      at = -1;
      reach = null;
      leaving = false;
      fresh = null;
      comparing = false;
    }
    current = path;
    if (file?.path !== path) file = null;
    error = null;
    if (!path) {
      file = null;
      return;
    }
    try {
      const next = await api.conflictFile(path);
      if (current !== path || ticket !== openTicket) return;
      // Decisions made for other versions of the file, as after an abort and a new merge, start
      // over: the same number of conflicts is no sign they still fit. What they made is kept,
      // to compare.
      writeResult();
      const was = stages.get(path);
      stages.set(path, next.stages);
      if (was !== undefined && was !== next.stages) {
        inlineBoxes.length = 0;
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
      // A fitting draft wins; a newer working result wins over a stale draft. Import all
      // markers and partial edits verbatim, rather than guessing that marker-free means correct.
      if (!hasWork(choices.get(path), texts.get(path)) && next.worktree != null && next.chunks.length) {
        texts = new Map(texts).set(path, workingText(next)!);
      }
      file = next;
      const count = next.chunks.filter((c) => c.kind === "conflict").length;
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
      unwritten = () => results.set(path, resultOf(of, decisions, text, by));
    }
    const state: Saved = { step, choices, texts, stages, results, old, seen, merged };
    kept.set(KEPT_CONFLICTS, state);
    const paths = conflicted;
    const make = () => {
      writeResult();
      return makeDraft(state.step, state, paths, Date.now());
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
    conflictSteps.step = stepConflict;
    conflictSteps.applyAll = applyAll;
    window.addEventListener("beforeunload", flush);
    return () => {
      reloadTicket++;
      openTicket++;
      if (conflictSteps.step === stepConflict) conflictSteps.step = null;
      if (conflictSteps.applyAll === applyAll) conflictSteps.applyAll = null;
      window.removeEventListener("beforeunload", flush);
      writeResult();
      flush();
      queueMicrotask(clearConflictScans);
    };
  });

  const picked = $derived(current ? (choices.get(current) ?? []) : []);
  const asText = $derived(current ? (texts.get(current) ?? null) : null);
  const conflicts = $derived((file?.chunks ?? []).filter((c): c is Conflict => c.kind === "conflict"));
  const open_ = $derived(asText ? openMarkers(asText.text) : picked.filter((c) => c === null).length);
  const stray = $derived(asText?.stray ?? 0);
  const lineByLine = $derived(!!file && file.chunks.length > 0);
  const kind = $derived(file ? kindOf(file, labelOf) : null);
  const showBase = $derived(prefs.get("oxbow.conflicts.showBase") && !!file?.base && lineByLine);

  /** Each conflict of the open file merged with both changes, where the sides changed different
   *  lines, with where each line comes from; null where they changed the same lines. */
  type MergedRow = { text: string; from: Choice | null; edge: "top" | "bottom" | "both" | null };
  const mergedRows = $derived(
    conflicts.map((chunk): MergedRow[] | null => {
      const lines = mergeConflict(chunk);
      if (!lines) return null;
      const rows = lines.map((l) => ({ text: l.text, from: l.from === "base" ? null : l.from === leftSide ? ("left" as Choice) : ("right" as Choice) }));
      return rows.map((r, i) => {
        const top = i === 0 || rows[i - 1].from !== r.from;
        const bottom = i === rows.length - 1 || rows[i + 1].from !== r.from;
        return { ...r, edge: r.from === null ? null : top && bottom ? "both" : top ? "top" : bottom ? "bottom" : null };
      });
    }),
  );
  /** Open conflicts of the open file that Apply Non-Conflicting Changes would merge. */
  const simpleOpen = $derived(mergedRows.filter((rows, k) => rows && (picked[k] ?? null) === null).length);

  /** Both changes of a conflict whose sides changed different lines. */
  function merge(k: number) {
    const rows = mergedRows[k];
    if (rows) decide(k, { lines: rows.map((r) => r.text), merged: true });
  }

  /** Apply Non-Conflicting Changes in the open file. */
  function applySimple() {
    if (!current || !file || asText) return;
    const { decisions, merged: n } = mergeSimple(file.chunks, picked);
    if (!n) return;
    choices = new Map(choices).set(current, decisions);
    const left = decisions.filter((d) => d === null).length;
    confirm.say(`Merged ${n} ${n === 1 ? "conflict" : "conflicts"} of ${splitPath(current).name}: the sides changed different lines.${left ? ` ${left} left for you.` : " It is ready to mark resolved."}`, "done");
  }

  /** Apply Non-Conflicting Changes in every conflicted file not being written as text. */
  let applying = $state(false);
  async function applyAll() {
    if (applying || !step) return;
    applying = true;
    try {
      let count = 0;
      let files = 0;
      let ready = 0;
      let next = choices;
      for (const path of conflicted) {
        if (texts.has(path)) continue;
        const f = path === current && file?.path === path ? file : await api.conflictFile(path);
        // Decisions made for other versions of the file are the file's own to sort out on opening.
        const was = stages.get(path);
        if (was !== undefined && was !== f.stages) continue;
        // An unopened working result may already hold external edits or rerere's resolution.
        // Only replace it once the user explicitly chose to work from the index sides.
        if (was === undefined && f.worktree != null) continue;
        const count_ = f.chunks.filter((c) => c.kind === "conflict").length;
        if (!count_) continue;
        stages.set(path, f.stages);
        const start = next.get(path)?.length === count_ ? next.get(path)! : Array<Decision>(count_).fill(null);
        const { decisions, merged: n } = mergeSimple(f.chunks, start);
        if (!n) continue;
        next = new Map(next).set(path, decisions);
        results.set(path, resultOf(f, decisions, null, sides));
        count += n;
        files++;
        if (decisions.every((d) => d !== null)) ready++;
      }
      choices = next;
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

  function decide(k: number, decision: Decision) {
    if (!current) return;
    const list = [...(choices.get(current) ?? [])];
    list[k] = decision;
    choices = new Map(choices).set(current, list);
  }

  /** Turn a conflict into lines to type, starting from what it holds: both sides while open. */
  function edit(k: number) {
    const chunk = conflicts[k];
    if (!chunk) return;
    const lines = linesOf(chunk, picked[k] ?? null, sides) ?? [...chunk[leftSide], ...chunk[rightSide]];
    fresh = k;
    decide(k, { lines: [...lines] });
  }

  function startText() {
    flushEditors();
    if (!current || !file?.text) return;
    const text = fileText(file.chunks, picked, sides, showBase, file.openEnd);
    texts = new Map(texts).set(current, { text, start: text, stray: strayMarkers(text, file.chunks) });
    at = -1;
  }

  function stopText() {
    textBox?.flush();
    if (!asText) return;
    if (!leaving && (asText.text !== asText.start || asText.text === file?.worktree)) {
      leaving = true;
      return;
    }
    dropText();
  }

  function dropText() {
    if (!current) return;
    if (asText) old = new Map(old).set(current, { path: current, result: asText.text, savedAt: Date.now() });
    const next = new Map(texts);
    next.delete(current);
    texts = next;
    leaving = false;
    at = -1;
  }

  function typedText(value: string) {
    if (!current || !asText || !file) return;
    texts = new Map(texts).set(current, { ...asText, text: value, stray: strayMarkers(value, file.chunks) });
  }

  /** Go to the next or previous conflict (⌥F5, ⇧⌥F5), in every pane at once. */
  function stepConflict(by: 1 | -1): boolean {
    // Text typed a moment ago counts too.
    textBox?.flush();
    const marks = asText ? markerStarts(asText.text) : null;
    const count = marks ? marks.length : conflicts.length;
    if (!count || !work) return false;
    const k = at < 0 || at >= count ? (by > 0 ? 0 : count - 1) : stepIndex(at, by, count);
    at = k;
    reach = marks ? null : k;
    // Once the blocks it is in are drawn.
    void tick().then(() => {
      if (at !== k || !work) return;
      if (marks) return textBox?.showLine(marks[k]);
      const targets = [...work.querySelectorAll<HTMLElement>(`[data-conflict="${k}"]`)];
      // Every place read first, then every pane scrolled: one layout, not one for each pane.
      const moves = targets.flatMap((target) => {
        const scroller = target?.closest<HTMLElement>(".code");
        return target && scroller ? [{ scroller, by: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8 }] : [];
      });
      for (const { scroller, by } of moves) scroller.scrollTop += by;
    });
    return true;
  }

  const stepCount = $derived(asText ? markerStarts(asText.text).length : conflicts.length);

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

  /** A decided conflict's lines, tinted by where they came from, rounded where that changes;
   *  made once for each choice, as a long conflict is drawn in several blocks. */
  type Picked = { text: string; from: Choice; edge: "top" | "bottom" | "both" | null };
  const pickedMade = new WeakMap<Conflict, Map<Choice, Picked[]>>();
  function pickedLines(chunk: Conflict, choice: Choice): Picked[] {
    let made = pickedMade.get(chunk);
    if (!made) pickedMade.set(chunk, (made = new Map()));
    let lines = made.get(choice);
    if (!lines) made.set(choice, (lines = makePicked(chunk, choice)));
    return lines;
  }
  function makePicked(chunk: Conflict, choice: Choice): Picked[] {
    const left = chunk[leftSide].map((text) => ({ text, from: "left" as Choice }));
    const right = chunk[rightSide].map((text) => ({ text, from: "right" as Choice }));
    const lines = choice === "left" ? left : choice === "right" ? right : [...left, ...right];
    return lines.map((l, i) => {
      const top = i === 0 || lines[i - 1].from !== l.from;
      const bottom = i === lines.length - 1 || lines[i + 1].from !== l.from;
      return { ...l, edge: top && bottom ? "both" : top ? "top" : bottom ? "bottom" : null };
    });
  }

  const resultParts = $derived(file ? resultBlocks(file.chunks, BLOCK) : []);

  /** About how many lines high a block of the result is, as it is decided now. */
  function partRows(part: ResultBlock): number {
    let rows = 0;
    for (const piece of part.pieces) {
      const chunk = file!.chunks[piece.ci];
      if (chunk.kind === "same") {
        rows += piece.to - piece.from;
        continue;
      }
      const choice = picked[piece.k] ?? null;
      if (piece.head) rows += choice === null ? 2.8 : 1.3;
      const lines = choice === null ? 0 : isMerged(choice) ? choice.lines.length : typeof choice === "object" ? (piece.head ? choice.lines.length : 0) : pickedLines(chunk, choice).length;
      rows += Math.max(0, Math.min(lines, piece.to) - piece.from);
    }
    return rows;
  }

  /** A block stays drawn while it holds a conflict being typed, so its text box is never made
   *  afresh, or the conflict stepped to. */
  const keepDrawn = (part: ResultBlock) =>
    (reach !== null && part.first <= reach && reach <= part.last) || part.pieces.some((p) => p.head && picked[p.k] !== null && typeof picked[p.k] === "object" && !isMerged(picked[p.k]));

  const leftItems = $derived(file ? sideItems(file.chunks, leftSide) : []);
  const rightItems = $derived(file ? sideItems(file.chunks, rightSide) : []);
  const baseItems = $derived(file && showBase ? sideItems(file.chunks, "base") : []);
  const leftBlocks = $derived(sideBlocks(leftItems, BLOCK));
  const rightBlocks = $derived(sideBlocks(rightItems, BLOCK));
  const baseBlocks = $derived(sideBlocks(baseItems, BLOCK));

  const syntaxStages = ["base", "ours", "theirs"] as const;
  type Stage = typeof syntaxStages[number];
  type IndexedSource = NonNullable<ReturnType<typeof indexedSyntaxText>>;

  function syntaxLayer(path: string, source: IndexedSource, theme: string, delay = 0, inherit?: SyntaxCheckpoint, onSettled?: () => void) {
    const slots = new Map<number, ReturnType<typeof reactiveSlot<Uint32Array>>>();
    const viewport = syntaxViewport(path, source, (block) => {
      const current = slots.get(block);
      if (current) current.value = viewport.ranges(block);
    }, { delay, inherit, onSettled, theme });
    return {
      source,
      viewport,
      ranges(block: number) {
        let current = slots.get(block);
        if (!current) {
          current = reactiveSlot();
          current.value = viewport.ranges(block);
          slots.set(block, current);
        }
        return current.value;
      },
    };
  }
  type SyntaxLayer = ReturnType<typeof syntaxLayer>;
  type SideSyntax = SyntaxLayer & { lines: number[] };
  type SideLoad = { key: string; snapshot: ConflictFile; requested: Set<Stage>; alive: boolean };
  let sideLoad = $state.raw<SideLoad>();
  let highlightedSides = $state.raw<Partial<Record<Stage, SideSyntax>>>({});
  const syntaxKey = $derived(file ? file.path + "\0" + file.stages : "");
  const syntaxPathFor = (file: ConflictFile, stage: Stage) =>
    file.renamed && file.renamed.side !== stage ? file.renamed.from : file.path;

  async function loadSides(load: SideLoad, withBase: boolean) {
    const { snapshot, requested } = load;
    const wanted: [boolean, boolean, boolean] = [false, false, false];
    syntaxStages.forEach((stage, i) => {
      if ((stage === "base" && !withBase) || !snapshot[stage] || requested.has(stage) || !syntaxLanguage(syntaxPathFor(snapshot, stage))) return;
      wanted[i] = true;
      requested.add(stage);
    });
    if (!wanted.includes(true)) return;
    try {
      const sources = await api.conflictSyntax(snapshot.path, snapshot.stages, wanted);
      if (!load.alive) return;
      const next = { ...highlightedSides };
      const theme = diffSyntaxTheme();
      syntaxStages.forEach((stage, i) => {
        const data = sources[i];
        const source = data && indexedSyntaxText(data.text);
        if (source && data) next[stage] = { ...syntaxLayer(syntaxPathFor(snapshot, stage), source, theme), lines: data.lines };
      });
      highlightedSides = next;
    } catch {
      // A newer conflict or an unreadable source leaves its text available.
    }
  }

  $effect(() => {
    const key = syntaxKey;
    const snapshot = untrack(() => file);
    if (!scope.isActive() || !key || !snapshot?.chunks.length || !snapshot.text) return;
    const load: SideLoad = { key, snapshot, requested: new Set(), alive: true };
    sideLoad = load;
    void loadSides(load, untrack(() => showBase));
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

  function drawSide(syntax: SideSyntax, items: SideItem[], part: Block) {
    return () => {
      const blocks = new Set<number>();
      for (let i = part.start; i < part.end; i++) {
        const item = items[i];
        if (item.kind !== "line") continue;
        const line = syntax.lines[item.no - 1];
        if (line) blocks.add(syntaxBlockOf(line));
      }
      return syntax.viewport.draw([...blocks]);
    };
  }

  function sideRanges(syntax: SideSyntax | undefined, number: number, shown: string): readonly CodeRange[] {
    const ranges = syntax?.ranges(syntaxBlockOf(number));
    return syntax && ranges ? lineSyntaxRanges(syntax.source, ranges, number, shown, true) : EMPTY_RANGES;
  }

  type ResultSyntax = SyntaxLayer & { key: string; starts: number[]; choices: Decision[]; left: ConflictSide };
  let resultCode = $state.raw<ResultSyntax>();
  let previousResult = $state.raw<Pick<ResultSyntax, "key" | "source" | "starts"> & { ranges: SyntaxLayer["ranges"] }>();
  const showResultCode = $derived(!asText && !comparing);
  $effect(() => {
    const key = syntaxKey;
    const choices = picked;
    const order = sides;
    const first = starts;
    const snapshot = untrack(() => file);
    const current = untrack(() => resultCode);
    const enabled = scope.isActive() && showResultCode;
    let inherit: SyntaxCheckpoint | undefined;
    if (current) {
      if (enabled && snapshot && current.key === key && current.left === order.left) {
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
    const source = indexedSyntaxLines(snapshot.chunks.map((chunk) =>
      chunk.kind === "same" ? chunk.lines : linesOf(chunk, choices[conflict++] ?? null, order) ?? []));
    if (!source) {
      resultCode = undefined;
      previousResult = undefined;
      return;
    }
    const releasePrevious = () => {
      if (!previousResult) return;
      // Lazy blocks register their requests during the same render.
      void tick().then(() => {
        if (resultCode === next && next.viewport.settled()) previousResult = undefined;
      });
    };
    const next: ResultSyntax = {
      ...syntaxLayer(snapshot.path, source, untrack(diffSyntaxTheme), current ? 140 : 0, inherit, releasePrevious),
      key, starts: first, choices, left: order.left,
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

  function drawResult(syntax: ResultSyntax, part: ResultBlock) {
    return () => {
      const blocks = new Set<number>();
      for (const piece of part.pieces) {
        const start = syntax.starts[piece.ci];
        for (let line = start + piece.from, end = start + piece.to; line < end; ) {
          const block = syntaxBlockOf(line);
          blocks.add(block);
          line = (block + 1) * SYNTAX_BLOCK_LINES + 1;
        }
      }
      return syntax.viewport.draw([...blocks]);
    };
  }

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
    return list?.length ? list.filter((c) => c === null).length : null;
  };

  function markResolved() {
    flushEditors();
    if (!current || !file || open_ || waiting) return;
    const name = splitPath(current).name;
    const request = {
      title: `Mark ${name} as resolved?`,
      icon: "stage",
      button: "Mark Resolved",
      status: `Resolving ${name}…`,
      done: `${name} is resolved.`,
    } as const;
    if (asText?.text === file.worktree && !stray) {
      markWorking();
      return;
    }
    if (asText) {
      run({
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
    const words = list.map((c) => (isMerged(c) ? "both changes merged" : typeof c === "object" ? "lines you typed" : c === "both" ? "both sides" : c === "left" ? leftLabel : rightLabel));
    const same = words.every((w) => w === words[0]);
    run({
      ...request,
      body: [
        "Oxbow writes your choices into ",
        { code: current },
        same && words.length > 1 ? `: ${words[0]} in all ${words.length} conflicts. ` : ". ",
        "Then git stages the file, which marks the conflict resolved.",
      ],
      action: { kind: "resolve", path: current, picks: list.map((d) => toResolution(d, sides)), stages: file.stages },
    });
  }

  /** Git stages an external result verbatim, including binary files and deletions. */
  function markWorking() {
    if (!current || !file || file.link || waiting) return;
    const name = splitPath(current).name;
    run({
      title: `Mark ${name} as resolved?`,
      body: ["Review the working result of ", { code: current }, ". Git stages the current file or its deletion without rewriting it. The absence of conflict markers does not prove the result is correct."],
      icon: "stage",
      button: "Mark Resolved",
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
    run({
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
    if (!file || lineByLine) return null;
    if (file.binary) return "This is a binary file. Review the working result in your editor and mark it resolved, or use a side’s version.";
    if (file.link) return "This is a symbolic link or a submodule, so it can’t be merged line by line. Pick one side’s version.";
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
  /** The old draft's lines; its last line break ends the last line, it doesn't add one. */
  const oldLines = $derived(oldDraft && oldDraft.result !== "" ? oldDraft.result.replace(/\n$/, "").split("\n") : []);
  const oldWhen = $derived(oldDraft ? since(oldDraft.savedAt) : "");
  /** Why the old draft can't become the text to edit, or null when it can. */
  const useWhy = $derived(textWhy ?? (asText && asText.text !== asText.start ? "Leave Edit as Text first: the text you typed would be replaced" : null));

  /** Edit the old draft's text as the file's result, from where it was left. */
  function useOld() {
    if (!current || !file || !oldDraft || useWhy) return;
    // Started from the file as it is, so leaving the text asks first.
    const start = fileText(file.chunks, picked, sides, showBase, file.openEnd);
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

  function typedBlock(snapshot: ConflictFile, k: number, value: string) {
    const choice = picked[k];
    if (file?.path !== snapshot.path || file.stages !== snapshot.stages || !choice || typeof choice !== "object" || isMerged(choice)) return;
    decide(k, { lines: splitLines(value) });
  }

  const radius = (edge: string | null) => (edge === "both" ? "9px" : edge === "top" ? "9px 9px 0 0" : edge === "bottom" ? "0 0 9px 9px" : "0");
</script>

{#snippet ink(text: string, ranges: readonly CodeRange[])}
  {#each paintWithSyntax(text, null, ranges, null, false) as piece, k (k)}
    {@const color = syntaxClass(piece)}{#if color}<span class={color}>{piece.text}</span>{:else}{piece.text}{/if}
  {/each}
{/snippet}

{#snippet resultInk(text: string, chunk: number, offset: number)}
  {@render ink(text, resultRanges(text, chunk, offset))}
{/snippet}

{#snippet sidePane(items: SideItem[], parts: Block[], label: string, note: string, color: number, choice: Choice | null, stage: Stage)}
  {@const syntax = sideLoad?.key === syntaxKey ? highlightedSides[stage] : undefined}
  <section class="pane" aria-label="{label}’s version">
    <header class="pane-head">
      <span class="cap" style:background={tint(color, "label")} style:color={plate(color)}>{label}</span>
      <span class="ellipsis note">{note}</span>
    </header>
    <div class="code side mono selectable">
      {#each parts as part (part.start)}
        <Lazy lines={part.rows} of={items} force={reach !== null && part.first <= reach && reach <= part.last} onDraw={syntax && drawSide(syntax, items, part)}>
          {#each items.slice(part.start, part.end) as item, j (j)}
            {@render sideItem(item, label, color, choice, syntax)}
          {/each}
        </Lazy>
      {/each}
    </div>
  </section>
{/snippet}

{#snippet sideItem(item: SideItem, label: string, color: number, choice: Choice | null, syntax: SideSyntax | undefined)}
        {#if item.kind === "head"}
          {@const decision = picked[item.k] ?? null}
          {@const chosen = choice !== null && (decision === choice || decision === "both")}
          <div class="chead" class:current={at === item.k && !asText} data-conflict={item.k} style:background={tint(color, "bar")}>
            <span style:color={plate(color)}>Conflict {item.k + 1}</span>
            <span class="spacer"></span>
            {#if choice === null || asText}
              <!-- The base and the text: nothing to take from here. -->
            {:else if chosen}
              <span class="in" style:color={plate(color)}><LucideIcon name="check" size={13} /> In result</span>
            {:else if isMerged(decision)}
              <span class="in" style:color={plate(color)}><LucideIcon name="check" size={13} /> Merged in result</span>
            {:else if decision !== null && typeof decision === "object"}
              <span class="in muted">Typed in the result</span>
            {:else}
              <button class="take" onclick={() => decide(item.k, choice)}>Take {label}</button>
            {/if}
          </div>
        {:else if item.kind === "empty"}
          <div class="line inblock end" style:background={tint(color, "soft")}><span class="no"></span><span class="text gone">Nothing here: {choice === null ? "these lines weren’t there" : `${label} removed these lines`}</span></div>
        {:else if item.kind === "fold"}
          <div class="fold"><LucideIcon name="ellipsis" size={13} /> {item.count} unchanged {item.count === 1 ? "line" : "lines"}</div>
        {:else}
          {@const sourceLine = syntax?.lines[item.no - 1] ?? item.no}
          <div class="line" class:inblock={item.k !== null} class:end={item.end} style:background={item.k !== null ? tint(color, "soft") : undefined}>
            <span class="no">{sourceLine || ""}</span><span class="text">{@render ink(item.text, sideRanges(syntax, sourceLine, item.text))}</span>
          </div>
        {/if}
{/snippet}

<!-- A piece of a block of the result: agreed lines, or a conflict's head and the lines picked. -->
{#snippet resultPiece(piece: Piece, name: string)}
  {@const chunk = file!.chunks[piece.ci]}
  {@const first = starts[piece.ci] + piece.from}
  {#if chunk.kind === "same"}
    {#each chunk.lines.slice(piece.from, piece.to) as text, j (j)}
      <div class="line"><span class="no">{first + j}</span><span class="text">{@render resultInk(text, piece.ci, piece.from + j)}</span></div>
    {/each}
  {:else}
    {@const k = piece.k}
    {@const choice = picked[k] ?? null}
    {#if piece.head && !choice}
      <div class="open" class:current={at === k} data-conflict={k}>
        <div class="open-head">
          <span class="ellipsis">Conflict {k + 1} · {mergedRows[k] ? "the sides changed different lines" : "both sides changed these lines"}</span>
          <span class="spacer"></span>
          {#if mergedRows[k]}<button class="pick merge" title="Take both changes: each side changed other lines of the version they started from" onclick={() => merge(k)}>Merge</button>{/if}
          <button class="pick" style:color={plate(leftColor)} onclick={() => decide(k, "left")}>{leftLabel}</button>
          <button class="pick" style:color={plate(rightColor)} onclick={() => decide(k, "right")}>{rightLabel}</button>
          <button class="pick" onclick={() => decide(k, "both")}>Both</button>
          {#if !textWhy}<button class="pick" title="Type the lines yourself, starting from both sides" onclick={() => edit(k)}>Edit</button>{/if}
        </div>
        <div class="placeholder">Pick a side, keep both, or edit</div>
      </div>
    {:else if choice && isMerged(choice)}
      {#if piece.head}
        <div class="bar merged" class:current={at === k} data-conflict={k}>
          <span>Conflict {k + 1}: merged by Oxbow, both changes in</span>
          {#if !textWhy}<button class="undo" onclick={() => edit(k)}>Edit</button>{/if}
          <button class="undo" onclick={() => decide(k, null)}>Undo</button>
        </div>
      {/if}
      {#each (mergedRows[k] ?? choice.lines.map((text) => ({ text, from: null, edge: null }))).slice(piece.from, piece.to) as line, j (j)}
        <div class="line picked automerged" style:background={line.from ? tint(colorFor(line.from), "bar") : undefined} style:border-radius={radius(line.edge)}>
          <span class="no">{first + j}</span><span class="text">{@render resultInk(line.text, piece.ci, piece.from + j)}</span>
        </div>
      {/each}
    {:else if piece.head && choice && typeof choice === "object"}
      {@const value = joinLines(choice.lines)}
      {@const snapshot = file!}
      <div class="bar" class:current={at === k} data-conflict={k}>
        <span>Conflict {k + 1}: typed by you{value === "" ? " · no lines, the conflict goes" : ""}</span>
        <button class="undo" onclick={() => decide(k, null)}>Undo</button>
      </div>
      <div class="typed">
        <EditBox
          path={snapshot.path}
          {value}
          first={starts[piece.ci]}
          tintOf={() => "color-mix(in srgb, var(--accent) 9%, transparent)"}
          label="Conflict {k + 1} of {name}"
          focus={fresh === k}
          onedit={(typed) => typedBlock(snapshot, k, typed)}
          bind:this={inlineBoxes[k]}
        />
      </div>
    {:else if choice && typeof choice !== "object"}
      {#if piece.head}
        <div class="bar" class:current={at === k} data-conflict={k}>
          <span>Conflict {k + 1}: {choice === "both" ? `both, ${leftLabel} first` : `took ${choice === "left" ? leftLabel : rightLabel}`}</span>
          {#if !textWhy}<button class="undo" onclick={() => edit(k)}>Edit</button>{/if}
          <button class="undo" onclick={() => decide(k, null)}>Undo</button>
        </div>
      {/if}
      {#each pickedLines(chunk, choice).slice(piece.from, piece.to) as line, j (j)}
        <div class="line picked" style:background={tint(colorFor(line.from), "bar")} style:border-radius={radius(line.edge)}>
          <span class="no">{first + j}</span><span class="text">{@render resultInk(line.text, piece.ci, piece.from + j)}</span>
        </div>
      {/each}
    {/if}
  {/if}
{/snippet}

<div class="conflicts">
  <aside class="files" aria-label="Conflicted files">
    <div class="ghead">
      <span>Conflicts</span>
      {#if step}<span class="count">{resolved.length} of {seen.length} {seen.length === 1 ? "file" : "files"} resolved</span>{/if}
    </div>
    <div class="track"><span class="fill" style:width="{seen.length ? (resolved.length / seen.length) * 100 : 0}%"></span></div>
    {#if step && conflicted.length}
      <button class="button small apply-all" disabled={applying} title="In every conflicted file, merge the conflicts where the sides changed different lines; the others stay for you" onclick={applyAll}>
        {applying ? "Merging…" : "Apply Non-Conflicting Changes"}
      </button>
    {/if}
    <div class="list">
      {#each conflicted as path (path)}
        {@const p = splitPath(path)}
        {@const left = conflictsIn(path)}
        {@const strays = texts.get(path)?.stray ?? 0}
        {@const what = current === path && kind && kind.short !== "Text" ? kind.short : null}
        <button class="file" class:on={current === path} onclick={() => open(path)}>
          <span class="mark warn"><LucideIcon name="triangle-alert" size={12} /></span>
          <span class="fwords">
            <span class="ellipsis"><span class="dir">{p.dir}</span>{p.name}</span>
            <span class="sub ellipsis" class:orange={left !== 0 || strays > 0} class:green={left === 0 && !strays}>
              {left === null ? (what ?? "Conflicted") : `${what ? `${what} · ` : ""}${left === 0 && strays ? `${strays} stray ${strays === 1 ? "marker" : "markers"}` : left === 0 ? "Ready to mark resolved" : `${left} ${left === 1 ? "conflict" : "conflicts"} left`}${texts.has(path) ? " · as text" : ""}`}{old.has(path) ? " · old draft" : ""}
            </span>
            {#if mergedIn(path)}<span class="sub ellipsis accent">{mergedIn(path)} merged by Oxbow</span>{/if}
          </span>
        </button>
      {/each}
      {#each resolved as path (path)}
        {@const p = splitPath(path)}
        <div class="file done">
          <span class="mark ok"><LucideIcon name="check" size={12} /></span>
          <span class="fwords">
            <span class="ellipsis"><span class="dir">{p.dir}</span>{p.name}</span>
            <span class="sub green">Resolved · staged</span>
            {#if mergedIn(path)}<span class="sub ellipsis accent" title="Oxbow merged these where the sides changed different lines; check them before you continue">{mergedIn(path)} merged by Oxbow</span>{/if}
          </span>
        </div>
      {/each}
      {#if automatic.length}
        <div class="ghead sub-head"><span>Merged automatically</span></div>
        {#each automatic as path (path)}
          {@const p = splitPath(path)}
          <div class="auto"><span class="check"><LucideIcon name="check" size={13} /></span><span class="ellipsis"><span class="dir">{p.dir}</span>{p.name}</span></div>
        {/each}
      {/if}
    </div>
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

  <div class="work" bind:this={work} style:--digits={digits}>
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
    {:else if file}
      {@const p = splitPath(file.path)}
      <div class="filebar">
        <span class="fname ellipsis"><span class="dir">{p.dir}</span>{p.name}</span>
        {#if kind}<span class="kind ellipsis" title={kind.long}>{kind.long}</span>{/if}
        <span class="spacer"></span>
        {#if waiting === current}
          <span class="waitnote">Save and quit {toolLabel} to come back here.</span>
        {/if}
        {#if lineByLine}
          <button
            class="chip"
            class:on={showBase}
            aria-pressed={showBase}
            disabled={!file.base}
            title={file.base ? "Show the version both sides started from" : "Both sides added this file, so there is no version they started from"}
            onclick={() => prefs.set("oxbow.conflicts.showBase", !prefs.get("oxbow.conflicts.showBase"))}
          >
            Common Ancestor
          </button>
        {/if}
        <button class="button small" disabled={!!toolWhy || !!waiting} title={toolWhy ?? `Open the working file in ${toolLabel}; git stages it if the tool reports success`} onclick={openTool}>
          {waiting === current ? `Waiting for ${toolLabel}…` : `Open in ${toolLabel}`}
        </button>
      </div>
      {#if tool && !toolWhy}
        <div class="olddraft">Git stages the file if the tool reports success. Git controls this file until the tool exits. If it fails or cancels, Git restores the prelaunch file; save a separate copy in the tool to keep unfinished edits. Undo does not restore conflict stages or rerere records.</div>
      {/if}
      {#if wholeOnly}
        <div class="empty">
          <span class="explain">{wholeOnly}</span>
          <div class="buttons">
            {#if !file.link}<button class="button primary" disabled={!!waiting} onclick={markWorking}>Mark Working File Resolved</button>{/if}
            <button class="button" onclick={() => takeFile(leftSide)}>{(leftSide === "ours" ? file.ours : file.theirs) ? `Use ${leftLabel}’s Version` : `Delete, as on ${leftLabel}`}</button>
            <button class="button" onclick={() => takeFile(rightSide)}>{(rightSide === "ours" ? file.ours : file.theirs) ? `Use ${rightLabel}’s Version` : `Delete, as on ${rightLabel}`}</button>
          </div>
        </div>
      {:else}
        {#key `${current}:${file.stages}`}
          <div class="sides">
            {#if showBase}
              {@render sidePane(baseItems, baseBlocks, "Common ancestor", "Before both changes", NO_BRANCH_COLOR, null, "base")}
            {/if}
            {@render sidePane(leftItems, leftBlocks, leftLabel, leftNote, leftColor, "left", leftSide)}
            {@render sidePane(rightItems, rightBlocks, rightLabel, rightNote, rightColor, "right", rightSide)}
          </div>
          <section class="pane result" aria-label="Result">
            <header class="pane-head">
              <b>Result</b>
              {#if asText && asText.text === file.worktree}<span class="small note">· Working file</span>{/if}
              <span class="stepper">
                <button class="step" aria-label="Previous conflict" title="Previous conflict (⇧⌥F5)" disabled={!stepCount} onclick={() => stepConflict(-1)}>
                  <LucideIcon name="chevron-left" size={13} />
                </button>
                <button class="step" aria-label="Next conflict" title="Next conflict (⌥F5)" disabled={!stepCount} onclick={() => stepConflict(1)}>
                  <LucideIcon name="chevron-right" size={13} />
                </button>
                <span class="small note">
                  {#if at >= 0 && at < stepCount}Conflict {at + 1} of {stepCount}{:else}{stepCount} {stepCount === 1 ? "conflict" : "conflicts"}{/if}
                </span>
              </span>
              {#if open_}
                <span class="orange small">· {open_} left</span>
              {:else if stray}
                <span class="orange small" title="Lines that look like conflict markers, without the rest of their block">· {stray} stray {stray === 1 ? "marker" : "markers"}</span>
              {:else if asText?.text === file.worktree}
                <span class="small note">· Review before staging</span>
              {:else}
                <span class="green small">· All decided</span>
              {/if}
              {#if draftNote?.kind === "failed"}
                <span class="orange small" title={draftNote.why}>· Draft not saved</span>
              {:else if draftNote && hasWork(picked, asText)}
                <span class="saved small" title="Your choices and text are saved in Oxbow’s own data, not in the repository, so quitting Oxbow keeps them. Mark Resolved writes them into the file.">· Draft saved</span>
              {/if}
              <span class="spacer"></span>
              <button
                class="chip"
                class:on={!!asText}
                aria-pressed={!!asText}
                disabled={!!textWhy}
                title={textWhy ?? (asText ? "Start from the index sides; the current text stays available as an old draft" : "Type the whole file, with git’s markers around the conflicts still open")}
                onclick={() => (asText ? stopText() : startText())}
              >
                {asText ? "Choose from Sides" : "Edit as Text"}
              </button>
              {#if !asText && simpleOpen}
                <button class="button small" onclick={applySimple} title="Merge the {simpleOpen} {simpleOpen === 1 ? 'conflict' : 'conflicts'} of this file where the sides changed different lines; the others stay for you">Apply Non-Conflicting Changes</button>
              {/if}
              {#if !asText}
                <button class="button small" onclick={() => takeFile(leftSide)} title="Use {leftLabel}’s whole file">All {leftLabel}</button>
                <button class="button small" onclick={() => takeFile(rightSide)} title="Use {rightLabel}’s whole file">All {rightLabel}</button>
              {/if}
              <button
                class="button primary small"
                disabled={open_ > 0 || !!waiting}
                title={open_ ? (asText ? "Remove every conflict marker first" : "Decide every conflict first") : undefined}
                onclick={markResolved}
              >
                Mark Resolved
              </button>
            </header>
            {#if oldDraft && comparing}
              <div class="olddraft">
                <span class="ellipsis">Your draft from {oldWhen}, for other versions of {p.name}. It isn’t put back by itself.</span>
                <span class="spacer"></span>
                <button class="button small" disabled={!!useWhy} title={useWhy ?? "Edit this text as the result of the file"} onclick={useOld}>Use as Text</button>
                <button class="button small" onclick={dropOld}>Discard Draft</button>
                <button class="button small" onclick={() => (comparing = false)}>Back to Result</button>
              </div>
            {:else if oldDraft}
              <div class="olddraft">
                <span class="ellipsis">A draft from {oldWhen} was made for other versions of {p.name}, so it isn’t put back.</span>
                <span class="spacer"></span>
                <button class="button small" onclick={() => (comparing = true)}>Compare</button>
                <button class="button small" onclick={dropOld}>Discard Draft</button>
              </div>
            {/if}
            {#if leaving}
              <div class="leaving">
                <span>Start from the index sides? The current result is kept as an old draft for comparison.</span>
                <span class="spacer"></span>
                <button class="button small" onclick={() => (leaving = false)}>Keep Editing</button>
                <button class="button small" onclick={dropText}>Choose from Sides</button>
              </div>
            {/if}
            {#if asText && asText.text === file.worktree}
              <div class="olddraft">Review this working result before staging. No markers does not prove it is correct.</div>
            {/if}
            <div class="code mono selectable">
              {#if oldDraft && comparing}
                {#each oldLines as line, i (i)}
                  <div class="line"><span class="no">{i + 1}</span><span class="text">{line}</span></div>
                {:else}
                  <p class="placeholder">An empty file: every line was taken out.</p>
                {/each}
              {:else if asText}
                <EditBox path={file.path} value={asText.text} syntaxText={maskConflictMarkers} tintOf={textTint} label="The whole result of {p.name}" onedit={typedText} bind:this={textBox} />
              {:else}
                {#each resultParts as part, b (b)}
                  <Lazy lines={partRows(part)} of={resultParts} force={keepDrawn(part)} onDraw={resultCode?.key === syntaxKey ? drawResult(resultCode, part) : undefined}>
                    {#each part.pieces as piece (`${piece.ci}:${piece.from}`)}
                      {@render resultPiece(piece, p.name)}
                    {/each}
                  </Lazy>
                {/each}
              {/if}
            </div>
          </section>
        {/key}
      {/if}
    {/if}
  </div>
</div>

<style>
  /* No cards: the files on the graph's paper, the two sides and the result parted by hairlines. */
  .conflicts {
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
  .sub-head {
    margin-top: 12px;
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
  .list {
    flex-grow: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .file {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 7px 8px;
    border-radius: var(--radius-m);
    text-align: left;
    width: 100%;
  }
  .file.on {
    background: var(--side-sel);
  }
  .mark {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    margin-top: 1px;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .mark.warn {
    background: var(--orange-soft);
    color: var(--orange);
  }
  .mark.ok {
    background: var(--green-soft);
    color: var(--green);
  }
  .fwords {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .dir {
    color: var(--text2);
  }
  .sub {
    font-size: var(--text-caption);
  }
  .orange {
    color: var(--orange);
  }
  .green {
    color: var(--green);
  }
  .accent {
    color: var(--accent);
  }
  .apply-all {
    align-self: stretch;
    margin: 6px 4px 2px;
  }
  .pick.merge {
    color: var(--accent);
  }
  .bar.merged span:first-child {
    color: var(--accent);
  }
  .line.automerged .no {
    color: var(--accent);
  }
  .small {
    font-size: var(--text-small);
    white-space: nowrap;
  }
  .auto {
    display: flex;
    gap: 8px;
    padding: 4px 8px 4px 12px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .check {
    display: flex;
    color: var(--green);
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
  .work {
    /* Room for the longest line number, as a file may have 100,000 lines. */
    --gutter: max(36px, calc(var(--digits) * 1ch + 14px));
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .sides {
    display: flex;
    height: 42%;
    min-height: 150px;
    border-bottom: 1px solid var(--sep);
  }
  .sides > .pane + .pane {
    border-left: 1px solid var(--sep);
  }
  .pane {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--win);
    overflow: hidden;
  }
  .result {
    flex: 1;
  }
  .pane-head {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 38px;
    flex-shrink: 0;
    padding: 0 10px;
    border-bottom: 1px solid var(--sep);
    font-size: var(--text-small);
  }
  .result > .pane-head {
    height: auto;
    min-height: 38px;
    flex-wrap: wrap;
    padding: 6px 10px;
  }
  .cap {
    padding: 1px 8px;
    border-radius: var(--radius-m);
    font-weight: 500;
    white-space: nowrap;
  }
  .note {
    color: var(--text2);
    min-width: 0;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spacer {
    flex-grow: 1;
  }
  .code {
    flex-grow: 1;
    overflow: auto;
    overflow-anchor: none;
    padding: 6px 8px 10px;
    font-family: var(--code-font);
    font-size: var(--code-size);
    line-height: var(--code-line);
    tab-size: var(--tab);
    color: var(--code-fg, var(--code));
    background: var(--surface-code);
  }
  .line {
    display: grid;
    grid-template-columns: var(--gutter) 1fr;
  }
  /* Side panes are narrow: lines scroll sideways instead of wrapping. */

  .no {
    color: var(--diff-number);
    text-align: right;
    padding-right: 10px;
    user-select: none;
    -webkit-user-select: none;
  }
  .text {
    white-space: pre-wrap;
    word-break: break-all;
    padding-right: 8px;
  }
  .gone {
    font-style: italic;
    color: var(--text2);
    font-family: var(--font);
  }
  .chead {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 26px;
    margin-top: 4px;
    padding: 0 4px 0 10px;
    border-radius: var(--radius-m) var(--radius-m) 0 0;
    font-family: var(--font);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .take,
  .pick {
    height: 20px;
    padding: 0 9px;
    border-radius: var(--radius-s);
    background: var(--field);
    font-family: var(--font);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .in :global(svg),
  .fold :global(svg) {
    vertical-align: -2px;
  }
  .in {
    font-weight: 500;
    padding-right: 6px;
  }
  .inblock.end {
    border-radius: 0 0 var(--radius-m) var(--radius-m);
    margin-bottom: 4px;
  }
  .fold {
    margin: 4px 0;
    padding: 0 12px;
    height: 22px;
    line-height: 22px;
    border-radius: var(--radius-m);
    background: var(--field);
    color: var(--text2);
    font-family: var(--font);
    font-size: var(--text-caption);
  }
  .open {
    margin: 4px 0;
    border-radius: var(--radius-m);
    background: var(--orange-soft);
  }
  .open-head {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 6px 0 10px;
    font-family: var(--font);
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--orange);
  }
  .placeholder {
    padding: 0 10px 6px calc(var(--gutter) + 10px);
    font-style: italic;
    color: var(--text2);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 4px;
    padding: 0 6px 2px calc(var(--gutter) + 10px);
    font-family: var(--font);
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .undo {
    font-size: var(--text-caption);
    color: var(--accent-text);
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
  .fname {
    font-weight: 600;
    flex-shrink: 0;
    max-width: 45%;
  }
  .fname .dir {
    font-weight: 400;
  }
  .kind {
    color: var(--text2);
    min-width: 0;
    flex-shrink: 2;
  }
  .waitnote {
    color: var(--text2);
    white-space: nowrap;
  }
  /* A toggle that reads as one: lit while on. */
  .chip {
    height: 24px;
    padding: 0 10px;
    border-radius: var(--radius-pill);
    font-size: var(--text-small);
    white-space: nowrap;
    color: var(--text2);
    border: 0.5px solid var(--sep);
  }
  .chip.on {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: transparent;
    color: var(--accent-text);
    font-weight: 500;
  }
  .chip:disabled {
    opacity: 0.45;
  }
  .stepper {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-left: 4px;
  }
  .stepper .note {
    margin-left: 4px;
    white-space: nowrap;
  }
  .step {
    width: 22px;
    height: 22px;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--icon);
  }
  .step:disabled {
    opacity: 0.4;
  }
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
  .typed {
    margin: 0 0 4px;
  }
  /* A draft that no longer fits the file: a quiet note, not a warning. */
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
  .muted {
    color: var(--text2);
  }
  /* The conflict stepped to: a quiet ring in the accent. */
  .open.current,
  .chead.current {
    box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .bar.current span:first-child {
    color: var(--text);
    font-weight: 600;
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
  .explain {
    max-width: 420px;
    line-height: 1.5;
  }
  .error {
    color: var(--red);
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 8px;
  }
</style>
