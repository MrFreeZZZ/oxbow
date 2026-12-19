<script lang="ts">
  import { defaultKeymap } from "@codemirror/commands";
  import { Compartment, EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
  import { Decoration, EditorView, ViewPlugin, drawSelection, keymap, lineNumbers, type ViewUpdate } from "@codemirror/view";
  import { untrack } from "svelte";
  import { browseLiteral, type BrowseJump, type BrowseMatches } from "./browseTree";
  import { codeEditorSyntax, codeEditorTheme } from "./codeEditorTheme";
  import { prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";

  let { path, text, matches, at, jump, scrollToFind, highlightedLines, wrap = false }: {
    path: string;
    text: string;
    matches: BrowseMatches | null;
    at: number;
    jump: BrowseJump | null;
    scrollToFind: boolean;
    highlightedLines?: ReadonlySet<number>;
    wrap?: boolean;
  } = $props();
  let host = $state<HTMLDivElement>();
  let editor = $state.raw<EditorView>();
  const tabs = new Compartment();
  const wrapping = new Compartment();
  const scope = useRepoScope();

  const searchHit = Decoration.mark({ class: "browse-find-hit" });
  const activeHit = Decoration.mark({ class: "browse-find-hit browse-find-active" });
  const highlightedLine = Decoration.line({ class: "browse-highlighted-line" });
  const activeLine = Decoration.line({ class: "browse-result-line" });
  type Hit = { from: number; to: number };
  type Paint = { highlightedLines?: ReadonlySet<number>; matches: BrowseMatches | null; active: Hit | undefined; line: number | undefined; result: Hit | undefined };
  const show = StateEffect.define<Paint>();
  const findState = StateField.define({
    create: (): Paint => ({ matches: null, active: undefined, line: undefined, result: undefined }),
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(show)) return effect.value;
      }
      return value;
    },
  });
  const marks = ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    constructor(view: EditorView) { this.paint(view); }
    update(update: ViewUpdate) {
      if (update.viewportChanged || update.startState.field(findState) !== update.state.field(findState)) this.paint(update.view);
    }
    paint(view: EditorView) {
      const { matches, active, line, result, highlightedLines } = view.state.field(findState);
      const ranges = [];
      if (highlightedLines?.size) {
        const doc = view.state.doc;
        const last = doc.lineAt(view.viewport.to).number;
        for (let n = doc.lineAt(view.viewport.from).number; n <= last; n++) {
          const start = doc.line(n).from;
          if (start !== line && highlightedLines.has(n)) ranges.push(highlightedLine.range(start));
        }
      }
      if (line !== undefined && line >= view.viewport.from && line <= view.viewport.to) ranges.push(activeLine.range(line));
      for (const { from, to } of view.visibleRanges) {
        if (result && result.from < to && result.to > from) {
          ranges.push(activeHit.range(Math.max(result.from, from), Math.min(result.to, to)));
        }
        let pending: Hit | undefined;
        if (!matches) continue;
        for (const hit of matches.between(from, to)) {
          const current = active && hit.from < active.to && hit.to > active.from;
          if (!current && pending?.to === hit.from) {
            pending.to = hit.to;
            continue;
          }
          if (pending) ranges.push(searchHit.range(pending.from, pending.to));
          pending = current ? undefined : hit;
          if (current) ranges.push(activeHit.range(hit.from, hit.to));
        }
        if (pending) ranges.push(searchHit.range(pending.from, pending.to));
      }
      this.decorations = Decoration.set(ranges, true);
    }
  }, { decorations: (plugin) => plugin.decorations });

  $effect(() => {
    if (!host) return;
    const name = path;
    const view = new EditorView({
      parent: host,
      doc: text,
      extensions: [
        codeEditorTheme,
        lineNumbers(),
        drawSelection(),
        keymap.of(defaultKeymap),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0", "aria-label": name, "aria-readonly": "true" }),
        tabs.of(EditorState.tabSize.of(untrack(() => prefs.get("oxbow.text.tabWidth")))),
        wrapping.of(untrack(() => wrap) ? EditorView.lineWrapping : []),
        EditorState.lineSeparator.of("\n"),
        codeEditorSyntax(name, undefined, scope.isActive),
        findState,
        marks,
      ],
    });
    // CodeMirror seeds the gutter with estimated heights before measuring the mounted view.
    view.dom.classList.add("browse-measuring");
    view.requestMeasure({ read: () => null, write: () => view.dom.classList.remove("browse-measuring") });
    editor = view;

    return () => {
      view.destroy();
      editor = undefined;
    };
  });

  $effect(() => {
    const width = prefs.get("oxbow.text.tabWidth");
    editor?.dispatch({ effects: [
      tabs.reconfigure(EditorState.tabSize.of(width)),
      wrapping.reconfigure(wrap ? EditorView.lineWrapping : []),
    ] });
  });

  let lastView: EditorView | undefined;
  let lastJump: BrowseJump | null = null;
  $effect(() => {
    const view = editor;
    if (!view) return;
    const active = matches?.at(at);
    const doc = view.state.doc;
    let line: number | undefined;
    let result: Hit | undefined;
    if (jump && jump.line >= 1 && jump.line <= doc.lines) {
      const target = doc.line(jump.line);
      line = target.from;
      const match = browseLiteral(jump.query, jump.matchCase).exec(target.text);
      if (match?.[0]) result = { from: line + match.index, to: line + match.index + match[0].length };
    }
    const jumping = line !== undefined && (jump !== lastJump || view !== lastView);
    const hit = jumping ? result : scrollToFind ? active : undefined;
    const target = hit ? EditorSelection.range(hit.from, hit.to) : jumping ? line : undefined;
    lastView = view;
    lastJump = jump;
    view.dispatch({ effects: [
      show.of({ matches, active, line, result, highlightedLines }),
      ...(target !== undefined ? [EditorView.scrollIntoView(target, { y: "center" })] : []),
    ] });
  });
</script>

<div class="code selectable" bind:this={host}></div>

<style>
  .code {
    flex-grow: 1;
    min-height: 0;
    background: var(--surface-code);
  }
  .code :global(.browse-measuring .cm-gutters) { visibility: hidden; }
  .code :global(.browse-find-hit) { background: var(--found-bg); }
  .code :global(.browse-find-active) { box-shadow: 0 0 0 1px var(--found-ring); }
  .code :global(.browse-highlighted-line) { background: var(--orange-soft); }
  .code :global(.browse-result-line) { background: var(--found-bg); }
</style>
