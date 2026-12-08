import { EMPTY_RANGES, type CodeRange, type SyntaxRole } from "./browseCodeSyntax.ts";

export const previewAbove = [
  "\tfn default() -> Self {",
  "\t\tSelf {",
  "\t\t\trequest_timeout: Duration::from_secs(10),",
];
export const previewBelow = ["\t\t\tretries: 2,", "\t\t}", "\t}"];
export const previewChange = { before: "\t\t\tlogin_timeout: Duration::from_secs(", after: ")," };

const roles = (...ranges: [number, number, SyntaxRole][]): readonly CodeRange[] =>
  ranges.map(([from, to, role]) => ({ from, to, role }));

// The text is fixed and only the digits change. The worker test checks both versions.
export const diffPreviewRanges = [
  roles([1, 3, "kw"], [4, 11, "fn"], [14, 16, "kw"]),
  EMPTY_RANGES,
  roles([18, 19, "kw"], [20, 28, "type"], [28, 30, "kw"], [30, 39, "fn"], [40, 42, "num"]),
  roles([16, 17, "kw"], [18, 26, "type"], [26, 28, "kw"], [28, 37, "fn"], [38, 40, "num"]),
  roles([10, 11, "kw"], [12, 13, "num"]),
  EMPTY_RANGES,
  EMPTY_RANGES,
];
