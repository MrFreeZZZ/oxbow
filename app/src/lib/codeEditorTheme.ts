import { StateEffect, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { firstSyntaxRange, MAX_CODE_BYTES, MAX_CODE_LINES, syntaxLanguage, syntaxRoles } from "./browseCodeSyntax";
import { syntaxBlockOf, syntaxViewport } from "./syntaxViewport";
import type { SyntaxCheckpoint } from "./browseCodeSyntax";

export const codeEditorTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--code-fg, var(--code))", fontSize: "var(--code-size)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--code-font)", lineHeight: "var(--code-line)" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--code-fg, var(--code))" },
  ".cm-line": { padding: "0 12px 0 8px" },
  ".cm-gutters": { backgroundColor: "var(--code-bg, var(--win))", border: "none", color: "var(--text2)" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "32px", padding: "0 4px 0 8px" },
  ".cm-cursor": { borderLeftColor: "var(--code-fg, var(--code))" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, & > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)",
  },
});

const marks = syntaxRoles.map((role) => Decoration.mark({ class: `syn-${role}` }));
const refreshSyntax = StateEffect.define<null>();

export type SyntaxText = (doc: Text) => (end: number) => string;

export function codeEditorSyntax(path: string, syntaxText?: SyntaxText) {
  if (!syntaxLanguage(path)) return [];
  return ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    reader: ReturnType<typeof syntaxViewport> | undefined;
    frame: number | undefined;

    constructor(view: EditorView) {
      this.read(view);
      this.show(view);
    }

    read(view: EditorView, delay = 0, inherit?: SyntaxCheckpoint) {
      this.reader?.dispose();
      this.reader = undefined;
      const doc = view.state.doc;
      if (!doc.length || doc.length > MAX_CODE_BYTES || doc.lines > MAX_CODE_LINES) {
        this.decorations = Decoration.none;
        return;
      }
      let prefix: ((end: number) => string) | undefined;
      this.reader = syntaxViewport(path, {
        lines: doc.lines,
        prefix(lines) {
          const end = doc.line(lines).to;
          return syntaxText ? (prefix ??= syntaxText(doc))(end) : doc.sliceString(0, end);
        },
      }, () => {
        this.frame ??= requestAnimationFrame(() => {
          this.frame = undefined;
          view.dispatch({ effects: refreshSyntax.of(null) });
        });
      }, { delay, inherit });
    }

    show(view: EditorView) {
      const blocks = new Set<number>();
      const blockOf = (offset: number) => syntaxBlockOf(view.state.doc.lineAt(offset).number);
      for (const { from, to } of view.visibleRanges) {
        for (let block = blockOf(from); block <= blockOf(to); block++) blocks.add(block);
      }
      this.reader?.show(blocks);
    }

    paint(view: EditorView) {
      const reader = this.reader;
      if (!reader) return;
      const blockOf = (offset: number) => syntaxBlockOf(view.state.doc.lineAt(offset).number);
      const add = [];
      for (const { from, to } of view.visibleRanges) {
        for (let block = blockOf(from); block <= blockOf(to); block++) {
          const ranges = reader.ranges(block);
          if (!ranges) continue;
          for (let i = firstSyntaxRange(ranges, from); i < ranges.length && ranges[i] < to; i += 3) {
            add.push(marks[ranges[i + 2]].range(Math.max(from, ranges[i]), Math.min(to, ranges[i + 1])));
          }
        }
      }
      // Until the current revision arrives, keep the old marks mapped through the edit.
      this.decorations = this.decorations.update({
        filter: (from, to) => {
          if (from >= view.viewport.to || to <= view.viewport.from) return false;
          const last = blockOf(Math.max(from, to - 1));
          // A paste inside a mark can map it across more than one block.
          for (let block = blockOf(from); block <= last; block++) {
            if (reader.ranges(block)) return false;
          }
          return true;
        },
        add,
        sort: true,
      });
    }

    update(update: ViewUpdate) {
      if (update.docChanged) {
        let through = syntaxBlockOf(update.startState.doc.lines);
        update.changes.iterChangedRanges((from) => {
          through = Math.min(through, syntaxBlockOf(update.startState.doc.lineAt(from).number));
        });
        this.decorations = this.decorations.map(update.changes);
        // Editing a closing marker can change the projected text above this edit.
        this.read(update.view, 140, syntaxText ? undefined : this.reader?.checkpoint(through));
        this.show(update.view);
      } else if (update.viewportChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshSyntax)))) {
        if (update.viewportChanged) this.show(update.view);
        this.paint(update.view);
      }
    }

    destroy() {
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
      this.reader?.dispose();
      this.decorations = Decoration.none;
    }
  }, { decorations: (plugin) => plugin.decorations });
}
