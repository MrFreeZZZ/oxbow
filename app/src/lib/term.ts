// Colors of a git command in the terminal blocks; they follow the app theme (--term-* in app.css).

import { words, type Word } from "./gitWords.ts";
import type { GitCommand } from "./types";

const COLORS: Record<Word["kind"], string> = {
  program: "var(--term-git)",
  sub: "var(--term-sub)",
  flag: "var(--term-flag)",
  string: "var(--term-str)",
  value: "var(--term-text)",
  arg: "var(--term-text)",
};
const SHA = "var(--term-sha)";

/** Split a shell-quoted command into colored words. */
export function tokens(display: string) {
  return words(display).map((word) => ({
    word,
    text: word.text,
    bold: word.kind === "program",
    color: word.kind === "arg" && /^[0-9a-f]{7,40}$/.test(word.text) ? SHA : COLORS[word.kind],
  }));
}

export function stdinPaths(command: GitCommand): string[] | null {
  if (!command.input || !command.args.includes("--pathspec-file-nul")) return null;
  return command.input.split("\0").slice(0, -1);
}

const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function visiblePath(pathspec: string): string {
  return JSON.stringify(pathspec.replace(/^:\(literal\)/, "")).replace(controls, (char) =>
    char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  );
}

/** printf decodes control bytes inside the quoted operands, without pasting them into the shell. */
export function commandForCopy(command: GitCommand): string {
  const paths = stdinPaths(command);
  if (!paths?.length) return command.display;
  const encode = new TextEncoder();
  const operands = paths.map((path) => {
    const escaped = path.replaceAll("\\", "\\\\").replace(controls, (char) =>
      Array.from(encode.encode(char), (byte) => `\\0${byte.toString(8).padStart(3, "0")}`).join(""),
    );
    return "'" + escaped.replaceAll("'", "'\\''") + "'";
  });
  return `printf '%b\\000' \\\n  ${operands.join(" \\\n  ")} |\n  ${command.display}`;
}

/** `path` with the home folder written as `~`, as a shell prompt shows it. */
export function tilde(path: string, home: string): string {
  if (!home) return path;
  const sep = home.includes("\\") ? "\\" : "/";
  const base = home.endsWith(sep) ? home.slice(0, -1) : home;
  if (path === base) return "~";
  return path.startsWith(base + sep) ? "~" + path.slice(base.length) : path;
}
