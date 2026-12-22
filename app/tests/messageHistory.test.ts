import { browsing, splitMessage, stepMessage } from "../src/lib/messageHistory.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import * as ts from "./transpile.ts";

const empty = { summary: "", description: "" };
const messages = ["Fix the build", "Add a test\n\nWith a body.\nOn two lines.", "Rename things"];

// A message splits at its first line; the blank line after it goes.
{
  assert.deepEqual(splitMessage("Fix the build"), { summary: "Fix the build", description: "" });
  assert.deepEqual(splitMessage("Add a test\n\nWith a body.\nOn two lines.\n"), { summary: "Add a test", description: "With a body.\nOn two lines." });
  assert.deepEqual(splitMessage("Windows\r\n\r\nline ends"), { summary: "Windows", description: "line ends" });
  assert.deepEqual(splitMessage(""), empty);
}

// ↑ in the empty box shows the newest, then older ones, and stops at the oldest; ↓ goes back
// to newer ones and then to the empty box.
{
  assert.equal(stepMessage(messages, -1, 1, empty), 0);
  assert.equal(stepMessage(messages, 0, 1, splitMessage(messages[0])), 1);
  assert.equal(stepMessage(messages, 1, 1, splitMessage(messages[1])), 2);
  assert.equal(stepMessage(messages, 2, 1, splitMessage(messages[2])), null);
  assert.equal(stepMessage(messages, 2, -1, splitMessage(messages[2])), 1);
  assert.equal(stepMessage(messages, 0, -1, splitMessage(messages[0])), -1);
  assert.equal(stepMessage(messages, -1, -1, empty), null);
}

// Text of your own, or a shown message you edited, keeps the keys for the cursor.
{
  const typed = { summary: "Fix the", description: "" };
  assert.equal(browsing(messages, -1, typed), false);
  assert.equal(stepMessage(messages, -1, 1, typed), null);
  const edited = { ...splitMessage(messages[1]), description: "With a body." };
  assert.equal(stepMessage(messages, 1, 1, edited), null);
  assert.equal(stepMessage(messages, 1, -1, edited), null);
  // Cleared again, the box starts over from the newest.
  assert.equal(stepMessage(messages, 1, 1, empty), 0);
}

// No messages yet: ↑ does nothing.
assert.equal(stepMessage([], -1, 1, empty), null);

const view = readFileSync(new URL("../src/lib/CommitForm.svelte", import.meta.url), "utf8");

function section(from: string, to: string) {
  const start = view.indexOf(from);
  assert(start >= 0, `CommitForm section start is missing: ${from}`);
  const end = view.indexOf(to, start);
  assert(end > start, `CommitForm section end is missing: ${to}`);
  return view.slice(start, end);
}

function templateDraft(summary = "Describe the change") {
  const description = "Explain why.  \n\n\nList the checks.";
  return { summary, description, amend: false, changelist: null, templateChecked: true,
    template: [summary, description].filter(Boolean).join("\n\n") as string | null };
}

function commitHistory(initialDraft: ReturnType<typeof templateDraft>, load: () => Promise<string[]>) {
  const source = `function setup(initialDraft, api) {
    let draft = $state.raw(initialDraft);
    let empty = false;
    const formOpen = false, lists = [{ id: "fix", name: "Fix" }];
    const pressed = (command, event) => command === event.command;
    const onCommitKey = () => {};
    const isTemplate = () => draft.template === [draft.summary, draft.description].filter(Boolean).join("\\n\\n");
    ${section("  export function pickList", "  let menu =").replace("export function", "function")}
    ${section("  function pickEmpty", "  /** What Commit takes")}
    ${section("  function discardUnchangedTemplate", "  const emptyBlocked")}
    ${section("  let messages: string[]", "\n</script>")}
    function press(command) {
      let prevented = false;
      onSummaryKey({ command, preventDefault() { prevented = true; } });
      return prevented;
    }
    return { press, pickEmpty, pickList, switchDraft(next) { draft = next; } };
  }`.replaceAll("templateNeedsEdit", "isTemplate()");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const compiled = compileModule(js, { filename: "commitHistory.svelte.js" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  const setup = Function("$", "browsing", "splitMessage", "stepMessage", `${compiled}; return setup;`)(runtime, browsing, splitMessage, stepMessage);
  let controls: ReturnType<typeof setup>;
  const close = runtime.effect_root(() => { controls = setup(initialDraft, { recentMessages: load }); });
  runtime.flush();
  return { ...controls, close };
}

test("Previous and Next restore the exact untouched template", async (t) => {
  for (const summary of ["", "Describe the change"]) {
    const draft = templateDraft(summary);
    const { description } = draft;
    const recentMessages = Promise.resolve(messages);
    const ui = commitHistory(draft, () => recentMessages);
    t.after(ui.close);
    ui.press("previousMessage");
    await recentMessages;
    assert.equal(draft.summary, "Fix the build");
    ui.press("nextMessage");
    assert.deepEqual({ summary: draft.summary, description: draft.description }, { summary, description });
  }
});

test("Down before history keeps native cursor movement and does not read Git", (t) => {
  const draft = templateDraft();
  const ui = commitHistory(draft, () => { assert.fail("Down requested recent messages"); });
  t.after(ui.close);
  assert.equal(ui.press("nextMessage"), false);
  assert.deepEqual(draft, templateDraft());
});

test("repeated Up shares one pending read and steps through both messages", async (t) => {
  const draft = templateDraft();
  const response = Promise.withResolvers<string[]>();
  let reads = 0;
  const ui = commitHistory(draft, () => { reads++; return response.promise; });
  t.after(ui.close);
  ui.press("previousMessage");
  ui.press("previousMessage");
  assert.equal(reads, 1);
  response.resolve(messages);
  await response.promise;
  assert.equal(draft.summary, "Add a test");
  assert.equal(reads, 1);
});

test("another draft reads its own messages and ignores an earlier pending reply", async (t) => {
  const first = templateDraft();
  const second = templateDraft("Second template");
  const firstRead = Promise.withResolvers<string[]>();
  const secondRead = Promise.withResolvers<string[]>();
  let reads = 0;
  const ui = commitHistory(first, () => (++reads === 1 ? firstRead.promise : secondRead.promise));
  t.after(ui.close);
  ui.press("previousMessage");
  ui.switchDraft(second);
  runtime.flush();
  ui.press("previousMessage");
  firstRead.resolve(["First repo's commit"]);
  await firstRead.promise;
  assert.deepEqual(first, templateDraft());
  assert.deepEqual(second, templateDraft("Second template"));
  secondRead.resolve(["Second repo's commit"]);
  await secondRead.promise;
  assert.equal(second.summary, "Second repo's commit");
  ui.press("nextMessage");
  assert.deepEqual(second, templateDraft("Second template"));
  assert.equal(reads, 2);
  ui.switchDraft(first);
  runtime.flush();
  assert.equal(first.summary, "Describe the change");
  ui.press("previousMessage");
  assert.equal(reads, 3, "switching back cannot use the other draft's cached history");
});

test("a different commit target keeps the displayed message with no path back to the template", async (t) => {
  for (const target of ["empty", "fix"]) {
    const draft = templateDraft();
    const response = Promise.resolve(messages);
    const ui = commitHistory(draft, () => response);
    t.after(ui.close);
    ui.press("previousMessage");
    await response;
    if (target === "empty") ui.pickEmpty();
    else ui.pickList(target);
    assert.equal(ui.press("nextMessage"), false);
    assert.equal(draft.summary, "Fix the build");
    assert.equal(draft.template, null);
  }
});

test("switching targets while history loads leaves the new target's message alone", async (t) => {
  const draft = templateDraft();
  const response = Promise.withResolvers<string[]>();
  const ui = commitHistory(draft, () => response.promise);
  t.after(ui.close);
  ui.press("previousMessage");
  ui.pickEmpty();
  response.resolve(messages);
  await response.promise;
  assert.equal(draft.summary, "");
  assert.equal(draft.description, "");
  assert.equal(draft.template, null);
});
