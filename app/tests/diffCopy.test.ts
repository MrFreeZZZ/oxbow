import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { divAttributes } from "./markup.ts";
import * as ts from "./transpile.ts";
import { fromAction } from "svelte/attachments";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { splitForFile } from "../src/lib/diffRows.ts";

const view = fs.readFileSync(new URL("../src/lib/DiffView.svelte", import.meta.url), "utf8");
const bindings = divAttributes(view, "selectable").filter(attr => {
  if (attr.type !== "AttachTag" || attr.expression.type !== "CallExpression") return false;
  const [action] = attr.expression.arguments;
  return action?.type === "Identifier" && action.name === "copyRoot";
});
assert.equal(bindings.length, 1, "Expected one copyRoot attachment on the selectable code");
const attachment = view.slice(bindings[0].start + "{@attach".length, bindings[0].end - 1);
const state = view.slice(view.indexOf("  let copySelection"), view.indexOf("  const syntaxBlocks"));
const lifecycle = view.slice(view.indexOf("  const codeRoots"), view.indexOf("  function beginMouseSelection"));
const selection = view.slice(view.indexOf("  function codeSelection"), view.indexOf("  function lineSelection"));
const events = view.slice(view.indexOf("  function beginMouseSelection"), view.indexOf("  function copyCode"));
const source = `
  function start(code, split = false, fullWidthOneSided = false) {
    let active = $state(true);
    let diff = $state.raw({ file: { path: "same.txt" } });
    let cut = $state.raw(null);
    const scope = { isActive: () => active };
    const copyParts = () => {};
    ${state}
    ${lifecycle}
    ${selection}
    ${events}
    attach(code, () => ${attachment});
    return {
      replace: (next) => diff = next,
      setCut: (next) => cut = next,
      setActive: (value) => active = value,
      select: () => copySelection = { code, x: 0, y: 0 },
      selected: () => copySelection?.code,
      selection: codeSelection,
      click: (target) => {
        beginMouseSelection({ target, button: 0 });
        endMouseSelection({ button: 0 });
      },
      pinned: () => mouseCopyBlock,
    };
  }
`;
const compiled = compileModule(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), {
  filename: "diffCopy.svelte.js", generate: "client",
}).js.code.replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");

function fixture(Element: unknown, document: unknown) {
  return Function("$", "untrack", "attach", "fromAction", "Element", "document", "splitForFile", `${compiled}; return start;`)(
    runtime, runtime.untrack, runtime.attach, fromAction, Element, document, splitForFile,
  );
}

test("copy accepts full-width selections in Side by Side but still requires a side for modified files", (t) => {
  class ElementRef {
    closest(selector: string) { return selector === ".code.selectable" ? code : null; }
    contains(node: ElementRef) { return node === line; }
  }
  const code = new ElementRef();
  const line = new ElementRef();
  const document = { getSelection: () => ({
    anchorNode: line, focusNode: line, rangeCount: 1, isCollapsed: false, getRangeAt: () => ({}), removeAllRanges() {},
  }) };
  const start = fixture(ElementRef, document);
  let copy!: ReturnType<typeof start>;
  t.after(runtime.effect_root(() => { copy = start(code, true, true); }));
  for (const status of ["added", "deleted", "untracked", "modified"]) {
    copy.replace({ file: { path: "same.txt", status } });
    runtime.flush();
    assert.equal(copy.selection()?.code, status === "modified" ? undefined : code, status);
  }
  const diff = { file: { path: "same.txt", status: "added" } };
  copy.replace(diff);
  runtime.flush();
  for (const cut of [{ lines: [3] }, null]) {
    copy.setCut(cut);
    runtime.flush();
    assert.deepEqual(copy.selection()?.root, [diff, cut]);
  }
});

test("copy selection expires when the same path shows a new diff or its tab is left", () => {
  class Code {
    closest() { return this; }
  }
  const code = new Code();
  let anchor: Code | null = null;
  const document = {
    getSelection: () => ({ anchorNode: anchor, removeAllRanges: () => { anchor = null; } }),
  };
  const start = fixture(Code, document);
  let copy!: ReturnType<typeof start>;
  const stop = runtime.effect_root(() => { copy = start(code); });
  const select = () => {
    anchor = code;
    copy.select();
    runtime.flush();
    assert.equal(copy.selected(), code);
  };
  const cleared = () => {
    runtime.flush();
    assert.equal(copy.selected(), undefined);
    assert.equal(anchor, null);
  };
  try {
    select();
    copy.replace({ file: { path: "same.txt" } });
    cleared();
    select();
    copy.setActive(false);
    cleared();
    const otherTab = new Code();
    anchor = otherTab;
    copy.setActive(true);
    runtime.flush();
    assert.equal(copy.selected(), undefined);
    assert.equal(anchor, otherTab);
    select();
  } finally {
    stop();
  }
  assert.equal(copy.selected(), undefined, "destroy clears the snapshot");
});

test("a caret pins its lazy block for Shift-click until a click outside", () => {
  class ElementRef {
    closest(selector: string) {
      if (this === line && selector === ".code.selectable") return code;
      if (this === line && selector === ".lazy") return { dataset: { block: "file:0:0" } };
      return null;
    }
    contains(node: ElementRef | null) { return this === code && node === line; }
  }
  const code = new ElementRef();
  const line = new ElementRef();
  const outside = new ElementRef();
  const document = { getSelection: () => ({ anchorNode: line, isCollapsed: true, removeAllRanges() {} }) };
  const start = fixture(ElementRef, document);
  let copy!: ReturnType<typeof start>;
  const stop = runtime.effect_root(() => { copy = start(code); });
  try {
    runtime.flush();
    copy.click(line);
    runtime.flush();
    assert.equal(copy.pinned(), "file:0:0");
    assert.equal(copy.selected(), undefined, "a caret alone does not show the Copy button");
    copy.click(outside);
    runtime.flush();
    assert.equal(copy.pinned(), undefined);
  } finally { stop(); }
});
