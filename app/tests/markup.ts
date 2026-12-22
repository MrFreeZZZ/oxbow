import assert from "node:assert/strict";
import { parse, type AST } from "svelte/compiler";

/** Find the tested element without depending on attribute order or class formatting. */
export function divAttributes(source: string, className: string) {
  const matches: AST.RegularElement[] = [];
  function visit(node: unknown) {
    if (!node || typeof node !== "object") return;
    if ("type" in node && node.type === "RegularElement") {
      const element = node as AST.RegularElement;
      const cls = element.attributes.find(attr => attr.type === "Attribute" && attr.name === "class");
      if (element.name === "div" && cls && source.slice(cls.start, cls.end).split(/[^\w-]+/).includes(className)) {
        matches.push(element);
      }
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(parse(source, { modern: true }).fragment);
  assert.equal(matches.length, 1, `Expected one div.${className}`);
  return matches[0].attributes;
}
