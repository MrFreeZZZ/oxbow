import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import type { CloneMatch } from "../src/lib/types.ts";

const sheet = readFileSync(new URL("../src/lib/CloneSheet.svelte", import.meta.url), "utf8");
const search = sheet.slice(sheet.indexOf("  $effect(() => {\n    const u = url.trim();\n    if (!u || phase"),
  sheet.indexOf("  function changeUrl"));
assert.ok(search.startsWith("  $effect"));
const script = ts.transpile(`
  let url = "https://example.invalid/first", phase = "ready", matches = [];
  ${search}
  return { matches: () => matches, setUrl: (next) => url = next };
`, { target: ts.ScriptTarget.ES2022 });

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Clone discards a late match and cancels only searches in flight", async () => {
  const requests: { url: string; id: string; resolve: (rows: CloneMatch[]) => void }[] = [];
  const cancelled: string[] = [];
  const timers = new Map<number, () => void>();
  let onEffect!: () => () => void;
  let timer = 0;
  let nextId = 0;
  const panel = Function("$effect", "setTimeout", "clearTimeout", "api", "crypto", script)(
    (effect: typeof onEffect) => { onEffect = effect; },
    (callback: () => void) => { timers.set(++timer, callback); return timer; },
    (id: number) => timers.delete(id),
    {
      cloneMatchesForUrl: (url: string, id: string) => new Promise<CloneMatch[]>((resolve) => requests.push({url, id, resolve})),
      cancelCloneMatches: async (id: string) => { cancelled.push(id); },
    },
    { randomUUID: () => String(++nextId) },
  );
  const start = () => {
    const destroy = onEffect();
    for (const [id, callback] of timers) { timers.delete(id); callback(); }
    return destroy;
  };
  const first = start();
  panel.setUrl("https://example.invalid/second");
  first();
  assert.deepEqual(cancelled, [requests[0].id]);
  const second = start();
  assert.equal(requests[1].url, "https://example.invalid/second");
  const found: CloneMatch = { path: "/second", name: "second", alreadyOpen: false };
  requests[1].resolve([found]);
  await settle();
  requests[0].resolve([{ path: "/first", name: "first", alreadyOpen: true }]);
  await settle();
  assert.deepEqual(panel.matches(), [found]);
  second();
  assert.deepEqual(cancelled, [requests[0].id]);
});

test("an unavailable folder check clears the old state without overriding a newer target", async () => {
  const start = sheet.lastIndexOf("  $effect(() => {", sheet.indexOf("api.folderState(path)"));
  const end = sheet.indexOf("\n  $effect(() => {", sheet.indexOf("api.folderState(path)"));
  const probe = sheet.slice(start, end);
  const requests = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  let checkFolder!: () => void;
  const panel = Function("$effect", "api", `let target = "/first", folder = "files"; ${probe}
    return {folder: () => folder, setTarget: (next) => target = next};`)(
    (effect: () => void) => { checkFolder = effect; },
    { folderState: (path: string) => {
      const request = Promise.withResolvers<string>();
      requests.set(path, request);
      return request.promise;
    } },
  );
  checkFolder();
  panel.setTarget("/second");
  checkFolder();
  requests.get("/first")!.reject(new Error("Old location unavailable"));
  await settle();
  assert.equal(panel.folder(), "files");
  requests.get("/second")!.reject(new Error("Current location unavailable"));
  await settle();
  assert.equal(panel.folder(), "missing");
});
