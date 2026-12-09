<script lang="ts">
  import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
  import { Annotation, Compartment, EditorState, RangeSetBuilder, StateEffect, Transaction } from "@codemirror/state";
  import { Decoration, EditorView, ViewPlugin, drawSelection, keymap, lineNumbers, type ViewUpdate } from "@codemirror/view";
  import { onDestroy, onMount, untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { codeEditorSyntax, codeEditorTheme } from "./codeEditorTheme";
  import { syntaxLanguage } from "./browseCodeSyntax";
  import { syntaxClass } from "./syntaxPaint";
  import { stopped } from "./api";
  import { keys } from "./keys";
  import { prefs } from "./prefs.svelte";
  import { applyFix, banner, drawnLines, mergedCheck, messageParts, notesByLine, paintLine, problemsByLine, status } from "./repoFiles";
  import { loadRepoFiles, repoFiles, untrack as untrackInRepo } from "./repoFileState.svelte";
  import type { FileCheck, FileProblem, RepoFileKind, RepoFileText } from "./types";

  const scope = useRepoScope();
  const { api } = scope;
  const stopTracking = untrackInRepo.bind(null, scope);

  let { kind, gitlab }: { kind: RepoFileKind; gitlab: boolean } = $props();

  const expectedRepo = repoFiles.repo;
  let file = $state<RepoFileText | null>(null);
  let text = $state("");
  /** What is on disk; nothing for a new file. */
  let saved = $state("");
  let checked = $state<FileCheck>({ problems: [], notes: [] });
  let error = $state<string | null>(null);
  let host: HTMLDivElement;
  let editor = $state.raw<EditorView>();
  let synced = "";
  let noteRows = $state<HTMLDivElement>();
  const drawn = $state({ from: 0, to: 0 });
  const syntax = new Compartment();
  const access = new Compartment();
  const checkedText = StateEffect.define<{ check: FileCheck; fallback: boolean }>();
  const externalText = Annotation.define<boolean>();
  /** The problem last gone to, highlighted in the list. */
  let current = $state<FileProblem | null>(null);
  /** Something else changed the file since it was opened here: what is on disk now, nothing
   *  when it was removed. The text typed stays until one of the two is picked. */
  let changed = $state<{ text: string | null } | null>(null);
  let saving = $state(false);
  /** Save was asked again while one was being written. */
  let again = false;
  /** Settings left the file, or the window closed: answers that come after are dropped. */
  let gone = false;

  const readOnly = $derived(file?.readOnly ?? null);
  const exists = $derived(file?.exists ?? false);
  const dirty = $derived(!!file && (text !== saved || !exists));
  const errors = $derived(checked.problems.filter((p) => p.level === "error").length);
  const notes = $derived(notesByLine(checked.notes));
  const lineHeight = $derived(Math.round(prefs.get("oxbow.text.fontSize") * prefs.get("oxbow.text.lineHeight")));
  let boxHeight = $state(0);
  const uncommitted = $derived(repoFiles.list?.files.find((f) => f.kind === kind)?.uncommitted ?? false);
  const bar = $derived(readOnly ? null : status(checked.problems, dirty, exists, uncommitted));
  /** A new file whose starter brings lines of its own, not only comments. */
  const suggested = $derived(!exists && kind === "mailmap" && /^(?!#)[^\n]*\S[^\n]*$/m.test(text));

  function positionNotes(view: EditorView) {
    if (!noteRows || !notes.size) return;
    const top = view.scrollDOM.scrollTop;
    noteRows.style.transform = `translateY(${-top}px)`;
    const next = drawnLines(top, boxHeight, lineHeight, view.state.doc.lines);
    if (drawn.from !== next.from) drawn.from = next.from;
    if (drawn.to !== next.to) drawn.to = next.to;
  }

  $effect(() => {
    const view = editor;
    if (!view || !notes.size || !noteRows) return;
    boxHeight;
    lineHeight;
    untrack(() => positionNotes(view));
  });

  open();

  onDestroy(() => {
    gone = true;
    clearTimeout(timer);
    api.stopReads([LANE]).catch(() => {});
  });

  const underlines = ViewPlugin.fromClass(class {
    problems = problemsByLine([]);
    fallback = false;
    decorations = Decoration.none;
    constructor(view: EditorView) {
      this.paint(view);
    }
    update(update: ViewUpdate) {
      let changed = false;
      for (const transaction of update.transactions) {
        for (const effect of transaction.effects) {
          if (!effect.is(checkedText)) continue;
          this.problems = problemsByLine(effect.value.check.problems);
          this.fallback = effect.value.fallback;
          changed = true;
        }
      }
      if (changed || update.docChanged || update.viewportChanged) this.paint(update.view);
    }
    paint(view: EditorView) {
      if (!this.problems.size && !this.fallback) {
        this.decorations = Decoration.none;
        return;
      }
      const marks = new RangeSetBuilder<Decoration>();
      let drawnLine = 0;
      for (const { from, to } of view.visibleRanges) {
        for (let at = from; at <= to; ) {
          const line = view.state.doc.lineAt(at);
          at = line.to + 1;
          if (drawnLine === line.number) continue;
          drawnLine = line.number;
          const problems = this.problems.get(line.number);
          if (!this.fallback && !problems) continue;
          let offset = line.from;
          for (const piece of paintLine(kind, line.text, problems ?? [])) {
            const end = offset + piece.text.length;
            const classes = [
              piece.comment && this.fallback ? syntaxClass({ role: "com" }) : "",
              piece.level === "error" ? "bad" : piece.level === "warn" ? "odd" : "",
            ].filter(Boolean).join(" ");
            if (classes) marks.add(offset, end, Decoration.mark({ class: classes }));
            offset = end;
          }
        }
      }
      this.decorations = marks.finish();
    }
  }, { decorations: (plugin) => plugin.decorations });

  const contentAccess = (locked: boolean) => [
    EditorState.readOnly.of(locked),
    EditorView.editable.of(!locked),
    EditorView.contentAttributes.of(locked ? { tabindex: "0", "aria-readonly": "true" } : {}),
  ];

  onMount(() => {
    synced = text;
    const view = new EditorView({
      parent: host,
      doc: text,
      extensions: [
        codeEditorTheme,
        syntax.of(codeEditorSyntax(file?.path ?? "")),
        access.of(contentAccess(!file || !!readOnly)),
        lineNumbers(),
        drawSelection(),
        history(),
        EditorState.tabSize.of(4),
        EditorView.contentAttributes.of(() => ({
          "aria-label": file?.path ?? "File",
          "aria-invalid": String(errors > 0),
          spellcheck: "false", autocorrect: "off", autocapitalize: "off",
        })),
        keymap.of([{ key: "Mod-s", run: () => { void save(); return true; } }, ...historyKeymap, ...defaultKeymap]),
        EditorView.domEventHandlers({
          scroll: (_event, view) => { positionNotes(view); },
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          positionNotes(update.view);
          if (update.transactions.some((tr) => tr.annotation(externalText))) return;
          text = synced = update.state.doc.toString();
          edited();
        }),
        underlines,
      ],
    });
    editor = view;
    return () => { editor = undefined; view.destroy(); };
  });

  function showText(next: string, undoable = false) {
    if (!editor || next === synced) return;
    const doc = editor.state.toText(next);
    synced = next;
    if (doc.eq(editor.state.doc)) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: doc },
      annotations: [externalText.of(true), Transaction.addToHistory.of(undoable)],
    });
  }

  $effect(() => {
    const next = text;
    if (next === synced) return;
    untrack(() => showText(next));
  });

  const codePath = $derived(file?.path ?? "");
  const locked = $derived(!file || !!readOnly);
  $effect(() => {
    editor?.dispatch({ effects: access.reconfigure(contentAccess(locked)) });
  });
  $effect(() => {
    editor?.dispatch({ effects: syntax.reconfigure(codeEditorSyntax(codePath)) });
  });
  $effect(() => {
    editor?.dispatch({ effects: checkedText.of({ check: checked, fallback: !syntaxLanguage(codePath) }) });
  });

  // Back from another app: a file changed there is taken in when nothing is typed here, and
  // said otherwise, before Save would write over it.
  function cameBack() {
    if (file && !readOnly && !saving && !changed) reread();
  }

  async function reread() {
    try {
      const read = await api.repoFileText(kind, gitlab);
      if (gone || saving) return;
      const there = read.exists ? read.text : null;
      if (there === (exists ? saved : null)) return;
      if (dirty) {
        changed = { text: there };
        return;
      }
      take(read);
    } catch {
      // Read again at the next return.
    }
  }

  /** The file as it is on disk, over what was typed. */
  function take(read: RepoFileText) {
    file = read;
    saved = read.exists ? read.text : "";
    text = read.text;
    changed = null;
    error = null;
    const drafts = { ...repoFiles.drafts };
    delete drafts[kind];
    repoFiles.drafts = drafts;
    check(true);
  }

  async function reload() {
    try {
      const read = await api.repoFileText(kind, gitlab);
      if (!gone) take(read);
    } catch (err) {
      if (!gone) error = String(err);
    }
  }

  async function open() {
    try {
      const read = await api.repoFileText(kind, gitlab);
      if (gone) return;
      file = read;
      saved = read.exists ? read.text : "";
      text = repoFiles.drafts[kind] ?? read.text;
      await check(true);
    } catch (err) {
      error = String(err);
    }
  }

  // The check of the text as it was typed last; an answer to an older text is dropped.
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The working copy and the history are being read for the checks; it stops when the file is left. */
  let reading = false;
  const LANE = "repo-file-check";

  /** Check the text at once by itself; while the working copy and the history are read for
   *  the rest, typing goes on being checked so, and the text is checked whole once they are in. */
  async function check(fresh: boolean) {
    const n = ++asked;
    try {
      const now = await api.checkRepoFile(kind, gitlab, text, fresh, false);
      if (n !== asked || gone) return;
      checked = mergedCheck(checked, now);
      if (!now.pending || reading) return;
      reading = true;
      try {
        await api.checkRepoFile(kind, gitlab, text, fresh, true, LANE);
      } finally {
        reading = false;
      }
      // Read now: the text as it is by then is checked whole, at once.
      if (!gone) await check(false);
    } catch (err) {
      if (n === asked && !gone && !stopped(err)) error = String(err);
    }
  }

  function edited() {
    error = null;
    const drafts = { ...repoFiles.drafts };
    if (text !== saved || !exists) drafts[kind] = text;
    else delete drafts[kind];
    repoFiles.drafts = drafts;
    clearTimeout(timer);
    timer = setTimeout(() => check(false), 250);
  }

  /** Select the part a problem is about. */
  function goTo(problem: FileProblem) {
    current = problem;
    if (!editor || problem.line < 1 || problem.line > editor.state.doc.lines) return;
    const line = editor.state.doc.line(problem.line);
    const anchor = Math.min(line.from + problem.from, line.to);
    const head = Math.min(line.from + Math.max(problem.from, problem.to), line.to);
    editor.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: "nearest", yMargin: 24 }) });
    editor.focus();
  }

  async function fix(problem: FileProblem) {
    const how = problem.fix;
    if (!how) return;
    if (how.kind === "replace") {
      text = applyFix(text, how);
      showText(text, true);
      edited();
      return;
    }
    await stopTracking(how.paths);
    await loadRepoFiles();
    await check(true);
  }

  /** Write the text as it is now. Only that text counts as saved: what is typed while it is
   *  written stays not saved, and a Save asked meanwhile comes after this one. `anyway` writes
   *  over what something else saved since the file was opened. */
  async function save(anyway = false) {
    if (!expectedRepo || errors || readOnly || !dirty || (changed && !anyway)) return;
    if (saving) {
      again = true;
      return;
    }
    saving = true;
    const sent = text;
    const over = anyway && changed ? changed.text : exists ? saved : null;
    try {
      const answer = await api.saveRepoFile(kind, gitlab, sent, over, expectedRepo);
      if (gone) return;
      if (answer.kind === "changed") {
        changed = { text: answer.text };
        return;
      }
      changed = null;
      saved = sent;
      if (file) file = { ...file, exists: true };
      if (text === sent) {
        const drafts = { ...repoFiles.drafts };
        delete drafts[kind];
        repoFiles.drafts = drafts;
      }
      error = null;
      await loadRepoFiles();
      await check(true);
    } catch (err) {
      if (!gone) error = String(err);
    } finally {
      saving = false;
      if (again && !gone) {
        again = false;
        save();
      }
    }
  }

  function revert() {
    if (!file) return;
    text = exists ? saved : file.text;
    edited();
  }
</script>

<svelte:window onfocus={cameBack} />

<div class="file-editor">
  {#if changed}
    <div class="banner changed" role="alert">
      <span class="what"
        >{#if changed.text === null}<code>{file?.path}</code> was removed from disk since you opened it here.{:else}<code>{file?.path}</code> was changed
          on disk since you opened it here.{/if} Your text isn't saved.</span
      >
      <button class="button mini" onclick={reload}>{changed.text === null ? "Discard My Text" : "Reload from Disk"}</button>
      <button class="button mini" disabled={errors > 0} onclick={() => save(true)}>Save Anyway</button>
    </div>
  {:else if readOnly}
    <p class="banner">{readOnly}</p>
  {:else if file && !exists}
    <p class="banner new">
      New file. Create writes <code>{file.path}</code>, and it shows up in Changes.{#if suggested}{" "}The lines below come from History: the same name
        with different e-mails.{/if}
    </p>
  {:else}
    <p class="banner">{banner(kind, gitlab)}</p>
  {/if}

  <div class="code selectable" bind:clientHeight={boxHeight}>
    <div class="editor-host" bind:this={host}></div>
    {#if notes.size}
      <div class="notes" aria-hidden="true">
        <div class="note-rows" bind:this={noteRows}>
          {#each { length: drawn.to - drawn.from } as _, k (drawn.from + k)}
            {@const line = drawn.from + k}
            {@const note = notes.get(line + 1)}
            {#if note}<div class="note {note.level ?? ''}" style:top="{line * lineHeight}px">{note.text}</div>{/if}
          {/each}
        </div>
      </div>
    {/if}
  </div>

  {#if checked.problems.length}
    <div class="problems" role="list" aria-label="Problems">
      {#each checked.problems as problem, i (i)}
        <div class="problem {problem.level}" class:current={current === problem} role="listitem">
          <button class="where" onclick={() => goTo(problem)} title={problem.line ? "Go to it" : undefined}>
            <svg class="icon mark" viewBox="0 0 16 16"
              ><path
                d={problem.level === "error" ? "M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8zM8 4.8v3.8M8 11h.01" : "M8 2.2 14.3 13.3H1.7zM8 6.3v3.3M8 11.4h.01"}
              /></svg
            >
            <span class="line-no">{problem.line ? `Line ${problem.line}` : "File"}</span>
            <span class="msg">{#each messageParts(problem.message) as part, j (j)}{#if part.code}<code>{part.text}</code>{:else}{part.text}{/if}{/each}</span>
          </button>
          {#if problem.fix && !readOnly}
            <button class="button mini" onclick={() => fix(problem)}>{problem.fix.label}</button>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if !readOnly}
    <div class="bar">
      {#if error}
        <span class="failed">{error}</span>
      {:else if bar}
        <span class:failed={bar.error} class:sub={!bar.error}>{bar.text}</span>
      {/if}
      <span class="spacer"></span>
      <button class="button small" disabled={!dirty || (!exists && text === file?.text)} onclick={revert}>Revert</button>
      <button class="button small primary" disabled={!dirty || errors > 0 || !!changed} onclick={() => save()} title={errors ? "Fix the errors underlined in red to save" : undefined}
        >{exists ? "Save" : "Create"} <span class="keys">{keys("Mod+S")}</span></button
      >
    </div>
  {/if}
</div>

<style>
  .file-editor {
    flex-grow: 1;
    min-height: 0;
    padding: 6px 30px 20px 28px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .banner {
    margin: 0;
    padding: 9px 12px;
    border-radius: var(--radius-l);
    background: var(--panel);
    border: 0.5px solid var(--panel-border);
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }

  .banner.changed {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    background: var(--accent-quiet);
    border-color: transparent;
    color: var(--accent-ink);
  }

  .banner.changed .what {
    flex-grow: 1;
    min-width: 0;
  }

  .banner.new {
    background: var(--accent-quiet);
    border-color: transparent;
    color: var(--accent-ink);
  }

  code {
    font-family: var(--mono);
    font-size: var(--text-caption);
  }

  .code {
    position: relative;
    flex-grow: 1;
    min-height: 120px;
    border-radius: var(--radius-l);
    border: 0.5px solid var(--panel-border);
    background: var(--code-bg, var(--win));
    overflow: hidden;
  }

  .code:focus-within {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }

  .editor-host {
    position: absolute;
    inset: 0;
  }

  .notes {
    position: absolute;
    inset: 0 0 0 50%;
    overflow: hidden;
    padding: 10px 0;
    pointer-events: none;
    text-align: right;
  }

  .note {
    position: absolute;
    inset-inline: 0;
    height: var(--code-line);
    padding: 0 12px 0 16px;
    font-family: var(--font);
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .note-rows {
    position: relative;
  }

  .note.warn {
    color: var(--orange);
  }

  .note.error {
    color: var(--danger);
  }

  .code :global(.bad),
  .code :global(.odd) {
    text-decoration-line: underline;
    text-decoration-style: wavy;
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
    text-decoration-skip-ink: none;
  }

  .code :global(.bad) {
    text-decoration-color: var(--danger);
  }

  .code :global(.odd) {
    text-decoration-color: var(--orange);
  }

  .problems {
    flex-shrink: 0;
    max-height: 168px;
    overflow-y: auto;
    border-radius: var(--radius-l);
    background: var(--panel);
    border: 0.5px solid var(--panel-border);
    font-size: var(--text-small);
  }

  .problem {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 32px;
    padding: 3px 6px 3px 0;
  }

  .problem + .problem {
    border-top: 0.5px solid var(--sep);
  }

  .problem.current {
    background: var(--side-sel);
  }

  .where {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 9px;
    align-self: stretch;
    padding-left: 12px;
  }

  .mark {
    width: 14px;
    height: 14px;
  }

  .error .mark {
    color: var(--danger);
  }

  .warn .mark {
    color: var(--orange);
  }

  .line-no {
    width: 50px;
    flex-shrink: 0;
    color: var(--text2);
    font-variant-numeric: tabular-nums;
  }

  .msg {
    min-width: 0;
    padding: 4px 0;
    line-height: 1.35;
  }

  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--text-small);
    flex-shrink: 0;
  }

  .failed {
    color: var(--danger);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sub {
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .spacer {
    flex-grow: 1;
  }

  .keys {
    opacity: 0.7;
    font-weight: 400;
    margin-left: 4px;
  }

  .button.small {
    min-width: 72px;
  }
</style>
