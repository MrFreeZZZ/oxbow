import { nextTab, stepperOf, tabStepper } from "../src/lib/tabs.ts";
import assert from "node:assert/strict";

// Tabs step by the whole list: from Summary back to the last file, even of hundreds, and round.
for (const count of [1, 3, 101, 200]) {
  const paths = Array.from({ length: count }, (_, i) => `file-${i}`);
  const last = paths[count - 1];
  assert.equal(nextTab(paths, null, -1), last);
  assert.equal(nextTab(paths, last, 1), null);
  assert.equal(nextTab(paths, null, 1), "file-0");
  assert.equal(nextTab(paths, "file-0", -1), null);
  // The arrow keys stop at the ends.
  assert.equal(nextTab(paths, null, -1, false), undefined);
  assert.equal(nextTab(paths, last, 1, false), undefined);
}
assert.equal(nextTab(["a", "b", "c"], "b", 1), "c");
assert.equal(nextTab([], null, 1), null);

// A list can mount empty, get its files later, empty out with a filter, or unmount.
{
  const node = {} as HTMLElement;
  const available = new Set<Element>();
  const step = () => true;
  const action = tabStepper(node, { step, canStep: false, available });
  assert.equal(available.has(node), false);
  assert.equal(stepperOf(node), step);
  action.update({ step, canStep: true, available });
  assert.equal(available.has(node), true);
  action.update({ step, canStep: false, available });
  assert.equal(available.has(node), false);
  action.update({ step, canStep: true, available });
  action.destroy();
  assert.equal(available.has(node), false);
  assert.equal(stepperOf(node), undefined);
}
