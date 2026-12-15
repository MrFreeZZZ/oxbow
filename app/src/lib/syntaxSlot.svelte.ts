import { syntaxPalette } from "./syntaxPalette";
import type { SyntaxSlot } from "./diffSyntax";

/** A missing block has its own signal before the worker sends the first result for it. */
export function reactiveSlot<T>(initial?: T): SyntaxSlot<T> {
  let value = $state.raw(initial);
  return {
    get value() { return value; },
    set value(next) { value = next; },
  };
}

// One-shot previews must also refresh if the dictionary changes under the same render key.
let generation = $state(syntaxPalette.generation);
syntaxPalette.onReset(() => { generation = syntaxPalette.generation; });
export const syntaxGeneration = () => generation;
