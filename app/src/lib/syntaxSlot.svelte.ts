import type { SyntaxSlot } from "./diffSyntax";

/** A missing block has its own signal before the worker sends the first result for it. */
export function reactiveSlot<T>(): SyntaxSlot<T> {
  let value = $state.raw<T | undefined>();
  return {
    get value() { return value; },
    set value(next) { value = next; },
  };
}
