import assert from "node:assert/strict";
import { test } from "node:test";
import { SYNTAX_BLOCK_LINES, syntaxRoles, type SyntaxBlock, type SyntaxRequest } from "../src/lib/browseCodeSyntax.ts";

test("Shiki keeps a multiline comment colored across Browse Files blocks", { timeout: 5000 }, async () => {
  const secondBlock = Promise.withResolvers<SyntaxBlock>();
  const worker = {
    onmessage: (_event: { data: SyntaxRequest }) => {},
    postMessage: (result: SyntaxBlock) => {
      if (result.block === 1) secondBlock.resolve(result);
    },
  };
  const global = Object.assign(globalThis, { self: worker });
  try {
    await import("../src/lib/browseCode.worker.ts");
    const first = ["/*", ...Array<string>(SYNTAX_BLOCK_LINES - 1).fill("a comment")].join("\n");
    const lastLine = "still a comment";
    worker.onmessage({ data: { id: 1, path: "example.ts", text: `${first}\n${lastLine}\n*/` } });
    const { id, ranges } = await secondBlock.promise;
    assert.equal(id, 1);
    assert.deepEqual([...ranges.slice(0, 3)], [first.length + 1, first.length + 1 + lastLine.length, syntaxRoles.indexOf("com")]);
  } finally {
    Reflect.deleteProperty(global, "self");
  }
});
