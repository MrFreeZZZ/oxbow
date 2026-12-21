<script lang="ts" module>
  import { defaultKeymap, insertTab } from "@codemirror/commands";
  import { RangeSet, EditorState, StateEffect, StateField } from "@codemirror/state";
  import {
    GutterMarker,
    gutterLineClass,
    BlockType,
    WidgetType,
    Decoration,
    EditorView,
    drawSelection,
    keymap,
    lineNumbers,
    type DecorationSet,
  } from "@codemirror/view";
  import { codeEditorTheme } from "./codeEditorTheme";

  export type LinePicker = {
    enabled(k: number): boolean;
    checked(k: number, index: number): boolean;
    toggle(k: number, index: number, shift: boolean): void;
  };
  type Box = { k: number; index: number; number: number; center: number };

  // The grid owns scrolling and undo across all three versions. CodeMirror owns the
  // entire document, selection, cursor and virtualization in this column.
  const layout = EditorView.theme({
    "&.cm-editor": { height: "auto", background: "transparent" },
    "&.cm-editor .cm-scroller": { overflow: "visible" },
    "&.cm-editor .cm-gutters": { background: "transparent", border: "none" },
    "&.cm-editor .cm-content": { padding: "0", minWidth: "0" },
    "&.cm-editor .cm-line": { padding: "0 10px 0 0", overflowWrap: "anywhere" },
    "&.cm-editor .conflict-indent": { whiteSpace: "pre" },
    "&.cm-editor .cm-lineNumbers .cm-gutterElement": {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      width: "var(--gutter)",
      minWidth: "var(--gutter)",
      boxSizing: "border-box",
      padding: "0 calc(var(--diff-gutter-gap) + var(--indicator-width)) 0 0",
    },
  });
  const indentMark = Decoration.mark({ class: "conflict-indent" });
  class LineTone extends GutterMarker {
    elementClass: string;
    constructor(tone: string) {
      super();
      this.elementClass = tone;
    }
  }
  const gutterTones = {
    added: new LineTone("diff-row-added"),
    removed: new LineTone("diff-row-removed"),
  };
  const repaint = StateEffect.define<{ lines: DecorationSet; gutter: RangeSet<GutterMarker> }>();
  const gutter = StateField.define<RangeSet<GutterMarker>>({
    create: () => RangeSet.empty,
    update(value, transaction) {
      for (const item of transaction.effects) {
        if (item.is(repaint)) return item.value.gutter;
      }
      return transaction.docChanged ? RangeSet.empty : value;
    },
    provide: (field) => gutterLineClass.from(field),
  });
  const marks = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      for (const item of transaction.effects) {
        if (item.is(repaint)) return item.value.lines;
      }
      return transaction.docChanged ? Decoration.none : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  class Space extends WidgetType {
    readonly height: number;
    constructor(height: number) {
      super();
      this.height = height;
    }
    eq(other: Space) {
      return this.height === other.height;
    }
    get estimatedHeight() {
      return this.height;
    }
    toDOM() {
      const node = document.createElement("div");
      node.style.height = this.height + "px";
      node.setAttribute("aria-hidden", "true");
      return node;
    }
  }
  const align = StateEffect.define<DecorationSet>();
  const spaces = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      for (const item of transaction.effects) {
        if (item.is(align)) return item.value;
      }
      return transaction.docChanged ? Decoration.none : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
</script>

<script lang="ts">
  import CheckboxMark from "./CheckboxMark.svelte";
  import { onMount, untrack } from "svelte";
  import { syntaxClass } from "./syntaxPaint";
  import { paintWithSyntax, wordRuns } from "./syntax";
  import { wordDiff } from "./series";
  import { diffInkRow } from "./diffInk.svelte";
  import type { CodeRange } from "./browseCodeSyntax";
  import type { ColumnDoc } from "./conflictColumns";
  import type { Text, ChangeSet } from "@codemirror/state";

  import { editorFind, showMatches } from "./editorFind";
  import type { ColumnSearch } from "./conflictNavigation";

  let {
    search,
    model,
    label,
    ink,
    gaps,
    draw,
    measure,
    onedit,
    onrow,
    viewport,
    focusRow = -1, picker,
  }: {
    search?: ColumnSearch;
    model: ColumnDoc;
    label: string;
    ink: (n: number, line: string) => readonly CodeRange[];
    gaps?: number[];
    draw: (start: number, length: number) => void | (() => void);
    measure?: (sizes: number[], line: number) => void;
    onedit?: (before: Text, after: Text, changes: ChangeSet) => void;
    onrow?: (row: number) => void;
    viewport?: HTMLElement;
    focusRow?: number;
    picker?: LinePicker;
  } = $props();

  let host: HTMLDivElement;
  let editor = $state.raw<EditorView>();
  let visible = $state.raw({ from: 0, to: 0 });
  let syncing = false;

  // Exclude the alignment widget attached to the first line. Measuring the
  // spacer as text would feed the previous gap into the next resize.
  function readSizes(view: EditorView) {
    const doc = view.state.doc;
    const starts = model.starts;
    const heights = new Array<number>(model.parts.length).fill(0);
    // Use consecutive boundaries rather than adding estimates for individual
    // wrapped lines. Offscreen lines share a height estimate in CodeMirror.
    let bottom = view.contentHeight;
    for (let i = heights.length - 1; i >= 0; i--) {
      if (starts[i] === starts[i + 1] || starts[i + 1] > doc.lines) continue;
      const first = view.lineBlockAt(doc.line(starts[i] + 1).from);
      const type = first.type;
      const top = Array.isArray(type) ? (type.find((b) => b.type === BlockType.Text)?.top ?? first.top) : first.top;
      heights[i] = Math.max(0, Math.round(bottom * 2) - Math.round(top * 2)) / 2;
      bottom = first.top;
    }
    return heights;
  }
  // Match the centered line number, including soft wraps but excluding alignment spacers.
  let positions = $state.raw<Box[]>([]);
  function positionsFor(view: EditorView) {
    const boxes: Box[] = [];
    if (!picker) return boxes;
    const doc = view.state.doc;
    const last = doc.lineAt(view.viewport.to).number;
    for (let n = doc.lineAt(view.viewport.from).number; n <= last; n++) {
      const i = model.owners[n - 1];
      const part = model.parts[i];
      if (!part || part.k === null) continue;
      const line = view.lineBlockAt(doc.line(n).from);
      const text = Array.isArray(line.type) ? line.type.find(b => b.type === BlockType.Text) ?? line : line;
      const index = n - 1 - model.starts[i];
      boxes.push({ k: part.k, index, number: part.first ? part.first + index : 0, center: text.top + text.height / 2 });
    }
    return boxes;
  }
  const request = {
    key: {},
    read: (view: EditorView) => ({ sizes: readSizes(view), line: view.defaultLineHeight, boxes: positionsFor(view) }),
    write: (result: { sizes: number[]; line: number; boxes: Box[] }) => {
      if (picker) positions = result.boxes;
      measure?.(result.sizes, result.line);
    },
  };

  onMount(() => {
    const editable = !!onedit;
    const view = new EditorView({
      parent: host,
      doc: model.text,
      extensions: [
        codeEditorTheme,
        editorFind,
        layout,
        marks,
        gutter,
        spaces,
        lineNumbers({
          formatNumber: (n) => (model.owners.length && model.parts[model.owners[0]]?.first ? String(n) : model.owners.length ? "·" : ""),
        }),
        EditorState.lineSeparator.of("\n"),
        EditorState.tabSize.of(parseInt(getComputedStyle(host).tabSize) || 4),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          "aria-label": label,
          "aria-readonly": String(!editable),
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
        }),
        editable
          ? [
              drawSelection(),
              keymap.of([{ key: "Tab", run: insertTab }, ...defaultKeymap]),
              EditorView.domEventHandlers({
                keydown(event, current) {
                  if (event.key !== "Escape") return false;
                  current.contentDOM.blur();
                  return true;
                },
              }),
            ]
          : [EditorState.readOnly.of(true), EditorView.editable.of(false)],
        EditorView.updateListener.of((update) => {
          if (update.viewportChanged || update.docChanged) visible = update.view.viewport;
          if (measure && (update.geometryChanged || update.viewportChanged || update.docChanged)) update.view.requestMeasure(request);
          if (syncing) return;
          if (update.docChanged) onedit?.(update.startState.doc, update.state.doc, update.changes);
          else if (update.selectionSet && update.view.hasFocus) {
            const n = update.state.doc.lineAt(update.state.selection.main.head).number;
            const row = model.owners[n - 1];
            if (row !== undefined) onrow?.(row);
          }
        }),
      ],
    });
    editor = view;
    visible = view.viewport;
    return () => view.destroy();
  });

  // Preserve the selection outside a changed region on a side pick or undo.
  $effect(() => {
    const view = editor;
    const value = model.text;
    if (!view) return;
    untrack(() => {
      const old = view.state.doc.toString();
      if (old === value) return;
      let start = 0,
        suffix = 0;
      const limit = Math.min(old.length, value.length);
      while (start < limit && old[start] === value[start]) start++;
      while (suffix < limit - start && old[old.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++;
      syncing = true;
      try {
        view.dispatch({ changes: { from: start, to: old.length - suffix, insert: value.slice(start, value.length - suffix) } });
      } finally {
        syncing = false;
      }
    });
  });

  $effect(() => {
    const view = editor;
    const i = focusRow;
    if (!view || i < 0) return;
    untrack(() => {
      // WebKit can scroll the shared grid to the previous DOM selection
      // while CodeMirror focuses the temporary line under CONFLICT.
      const top = viewport?.scrollTop;
      const pos = view.state.doc.line(model.starts[i] + 1).from;
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
      if (viewport && top !== undefined && viewport.scrollTop !== top) viewport.scrollTop = top;
    });
  });

  $effect(() => {
    const view = editor;
    if (!view || !gaps) return;
    const doc = view.state.doc;
    const widgets = [];
    for (const [i, height] of gaps.entries()) {
      // Keep zero-height boundaries too. Adding/removing one on each
      // measurement changes CodeMirror's estimates for adjacent wrapped lines.
      if (!model.parts[i] || model.starts[i] === model.starts[i + 1]) continue;
      const pos = doc.line(model.starts[i] + 1).from;
      widgets.push(Decoration.widget({ widget: new Space(height), side: -1, block: true }).range(pos));
    }
    const next = Decoration.set(widgets, true);
    untrack(() => {
      if (!RangeSet.eq([view.state.field(spaces)], [next])) view.dispatch({ effects: align.of(next) });
      view.requestMeasure(request);
    });
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    const doc = view.state.doc;
    const first = doc.lineAt(Math.min(visible.from, doc.length)).number;
    const end = doc.lineAt(Math.min(visible.to, doc.length)).number;
    const register = draw;
    return register(first, end - first + 1);
  });

  $effect(() => {
    const view = editor;
    if (!view) return;
    const doc = view.state.doc;
    const ranges = [];
    const numbers = [];
    const last = doc.lineAt(Math.min(visible.to, doc.length)).number;
    for (let n = doc.lineAt(Math.min(visible.from, doc.length)).number; n <= last; n++) {
      const line = doc.line(n);
      const i = model.owners[n - 1];
      if (i === undefined) continue;
      const part = model.parts[i];
      const offset = n - 1 - model.starts[i];
      const extra = part.k !== null ? " conflict-source" : "";
      ranges.push(Decoration.line({ class: "diff-grid diff-ink " + diffInkRow(part.tone) + extra }).range(line.from));
      // WebKit can wrap after the indent alone, leaving an empty first row.
      // Keep short indents with the code. Deep indents still need to wrap.
      const indent = /^(?: {1,8}|\t)(?=\S)/.exec(line.text);
      if (indent) ranges.push(indentMark.range(line.from, line.from + indent[0].length));
      if (part.tone === "added" || part.tone === "removed") numbers.push(gutterTones[part.tone].range(line.from));
      const compared = part.other?.[offset];
      const words = compared === undefined || compared === line.text ? null : wordDiff(compared, line.text)[1];
      const syntax = part.first ? ink(part.first + offset, line.text) : [];
      let at = line.from;
      for (const run of wordRuns(paintWithSyntax(line.text, words, syntax, null, true))) {
        const start = at;
        for (const piece of run.parts) {
          const end = at + piece.text.length;
          const name = syntaxClass(piece);
          if (name && end > at) ranges.push(Decoration.mark({ class: name }).range(at, end));
          at = end;
        }
        if (run.word && at > start) ranges.push(Decoration.mark({ class: "diff-fragment" }).range(start, at));
      }
    }
    const painted = { lines: Decoration.set(ranges, true), gutter: RangeSet.of(numbers) };
    untrack(() => view.dispatch({ effects: repaint.of(painted) }));
  });

  $effect(() => {
    const target = editor;
    const next = search;
    if (target) untrack(() => showMatches(target, next));
  });
</script>

<div class={["block conflict-code selectable", { blank: !model.owners.length && !onedit }]} bind:this={host}></div>
{#if picker}
  {#each positions as pos (pos.k + ":" + pos.index)}
    {#if picker.enabled(pos.k)}
      {const on = $derived(picker.checked(pos.k, pos.index))}
      <button class={["pick", { on }]} role="checkbox" aria-checked={on}
        data-line={pos.number || undefined} style:top={pos.center + "px"}
        aria-label="{on ? 'Unselect' : 'Select'} {label} line {pos.number || pos.index + 1} in conflict {pos.k + 1}"
        data-tooltip="Pick this line; Shift-click picks a range"
        onclick={e => picker?.toggle(pos.k, pos.index, e.shiftKey)}><CheckboxMark {on} /></button>
    {/if}
  {/each}
{/if}

<style>
  .pick {
    position: absolute;
    left: 5px;
    transform: translateY(-50%);
    display: flex;
    width: 14px;
    height: 14px;
    border-radius: var(--radius-xs);
    z-index: 1;
    cursor: pointer;
  }
  .pick:focus-visible { box-shadow: var(--focus-ring); }

  .blank {
    visibility: hidden;
  }
  .block :global(.diff-row-added) {
    --diff-band: var(--diff-add-word, var(--add-word));
  }
  .block :global(.diff-row-removed) {
    --diff-band: var(--diff-del-word, var(--del-word));
  }
  .block {
    tab-size: var(--tab, 4);
  }
</style>
