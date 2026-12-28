import assert from "node:assert/strict";
import test from "node:test";
import { FavoriteDrafts, closeWarning, restartProblem, confirmDraftClose } from "../src/lib/favorites/drafts.ts";
import { entry } from "./favoritesFixture.ts";

test("card and form share the editor, foreign edits, relink, deletion and Undo follow the ID", () => {
  const drafts = new FavoriteDrafts();
  drafts.edit(entry, "card");
  assert.equal(drafts.count, 0);
  drafts.update(entry.id, { text: "draft", start: 1, end: 4, direction: "backward" });
  drafts.edit(entry, "form");
  const input = drafts.get(entry.id)!;
  assert.equal(input.text, "draft");
  assert.equal(input.direction, "backward");
  const next = { ...entry, note: "new", noteRevision: 2 };
  drafts.sync([next]);
  assert.equal(drafts.conflict(entry.id), "This note was updated in another tab.");
  drafts.showLatest(entry.id);
  assert.equal(drafts.get(entry.id)?.latest, true);
  drafts.keepMine(entry.id);
  assert.deepEqual(drafts.get(entry.id), input);
  drafts.sync([{ ...next, label: "B", key: { kind: "file", path: "B" } }]);
  assert.equal(drafts.relinked.get(entry.id), "This favorite was relinked to B in another tab.");
  drafts.sync([next]);
  assert.equal(drafts.relinked.get(entry.id), "This favorite was relinked to A in another tab.");
  drafts.sync([{ ...entry, id: "other" }]);
  assert.deepEqual(drafts.removed, [next]);
  assert.equal(drafts.count, 1);
  drafts.sync([next]);
  assert.deepEqual(drafts.removed, []);
  assert.deepEqual(drafts.get(entry.id), input);
  drafts.discard(entry.id);
  assert.equal(drafts.count, 0);
});

test("only dirty editors, removed drafts and new form input affect close and restart", async () => {
  const tabs = [new FavoriteDrafts(), new FavoriteDrafts(), new FavoriteDrafts()];
  for (const tab of tabs) tab.edit(entry, "form");
  tabs[1].addText = "new";
  assert.equal(await confirmDraftClose([tabs[0], tabs[2]], async () => assert.fail()), true);
  tabs[0].update(entry.id, { text: "edit" });
  tabs[0].sync([]);
  const asked: string[] = [];
  assert.equal(await confirmDraftClose(tabs.slice(0, 2), async text => { asked.push(text); return false; }), false);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /2 unsaved/);
  assert.match(restartProblem(tabs)!, /before restarting/);
  assert.match(closeWarning("conflict", "disk full", tabs)!, /disk full.*2 unsaved/s);
  assert.match(closeWarning("review", null, tabs)!, /2 unsaved/);
  assert.equal(await confirmDraftClose(tabs, async () => true), true);
  assert.equal(tabs[0].count, 1);
  tabs[0].discard(entry.id);
  tabs[1].addText = "";
  assert.equal(restartProblem(tabs), null);
  assert.equal(closeWarning("review", null, tabs), null);
});

test("the actual window guards keep drafts after Cancel, coordinate quit and block restart", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("./transpile.ts");
  const source = readFileSync(new URL("../src/RepoWindow.svelte", import.meta.url), "utf8");
  const between = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const guards = between("const favoriteDrafts =", "async function tabDraftProblem") +
    between("let askingToClose", "onMount(() =>") + between("const guards = beforeUpdateRestart", "const stops =");
  const drafts = [new FavoriteDrafts(), new FavoriteDrafts(), new FavoriteDrafts()];
  const screens = new Map(drafts.map((tab, id) => [id, { scope: {
    id, favorites: { drafts: tab }, draftSaves: { retry() {}, settle: async () => null },
  } }]));
  const replies: string[] = [];
  const questions: string[] = [];
  let cancelled = 0, prevented = 0, destroyed = 0;
  let review: string | null = null;
  const globals = {
    screens, confirmDraftClose, restartProblem, closeWarning, blocked: false,
    ask: async (text: string) => { questions.push(text); return false; },
    draftSaves: () => [], settleReviewSaves: async () => review, keepMessagesForRestart: () => null,
    beforeUpdateRestart: (guard: unknown) => guard,
    api: { cancelQuit: async () => cancelled++ },
    getCurrentWindow: () => ({ destroy: () => destroyed++ }),
    message: async (text: string) => { questions.push(text); return replies.shift(); },
  };
  const js = ts.transpile(guards, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const window = Function(...Object.keys(globals), `${js}; return { closeRequested, beforeCloseBatch, restart: guards };`)(...Object.values(globals));
  const close = () => window.closeRequested({ preventDefault: () => prevented++ });
  drafts[0].addText = "keep";
  assert.equal(await window.beforeCloseBatch([1, 2]), true);
  assert.equal(questions.length, 0);
  drafts[1].addText = "new";
  drafts[2].edit(entry, "form");
  drafts[2].update(entry.id, { text: "unsaved" });
  assert.equal(await window.beforeCloseBatch([1, 2]), false);
  assert.match(questions.pop()!, /2 unsaved/);
  assert.match(await window.restart(), /Favorites/);
  replies.push("Cancel", "Close Without Saving");
  await close();
  assert.match(questions.pop()!, /3 unsaved/);
  assert.deepEqual([cancelled, prevented, destroyed], [1, 1, 0]);
  assert.equal(drafts[2].get(entry.id)?.text, "unsaved");
  review = "disk full";
  await close();
  assert.match(questions.pop()!, /disk full.*3 unsaved/s);
  assert.deepEqual([cancelled, prevented, destroyed], [1, 2, 1]);
  for (const draft of drafts) draft.clear();
  review = null;
  await close();
  assert.equal(questions.length, 0);
  assert.equal(await window.restart(), null);
});
