import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { ColumnSearch } from "./conflictNavigation";

const setMatches = StateEffect.define<ColumnSearch | undefined>();
const matches = StateField.define<ColumnSearch | undefined>({
  create: () => undefined,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setMatches)) return effect.value;
    return transaction.docChanged ? undefined : value;
  },
});

const hit = Decoration.mark({ class: "column-hit" });
const current = Decoration.mark({ class: "column-hit current-hit" });

const highlights = ViewPlugin.fromClass(class {
  decorations = Decoration.none;
  constructor(view: EditorView) { this.paint(view); }
  update(update: ViewUpdate) {
    if (update.viewportChanged || update.startState.field(matches) !== update.state.field(matches)) this.paint(update.view);
  }
  paint(view: EditorView) {
    const search = view.state.field(matches);
    if (!search) {
      this.decorations = Decoration.none;
      return;
    }
    const { offsets, length, active } = search;
    const ranges = [];
    for (const { from, to } of view.visibleRanges) {
      let lo = 0, hi = offsets.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offsets[mid] + length <= from) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < offsets.length && offsets[i] < to; i++) {
        const start = offsets[i];
        ranges.push((start === active ? current : hit).range(Math.max(start, from), Math.min(start + length, to)));
      }
    }
    this.decorations = Decoration.set(ranges);
  }
}, { decorations: (plugin) => plugin.decorations });

export const editorFind = [matches, highlights];

// Only a search command scrolls. A live edit or a side pick just updates the paint.
export function showMatches(view: EditorView, search: ColumnSearch | undefined) {
  const prior = view.state.field(matches);
  if (!prior && !search) return;
  const effects = [setMatches.of(search)];
  if (search?.active !== undefined && search.reveal !== undefined && search.reveal !== prior?.reveal && search.active < view.state.doc.length) {
    view.dispatch({ effects: [...effects, EditorView.scrollIntoView(search.active, { y: "center" })] });
  } else view.dispatch({ effects });
}
