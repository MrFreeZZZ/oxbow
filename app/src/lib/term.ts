// Colors of a git command in the terminal blocks; they follow the app theme (--term-* in app.css).

import { words, type Word } from "./gitWords.ts";
import { quoteGitArg } from "./compareRefs.ts";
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
    color: word.kind === "arg" && /^[0-9a-f]{7,64}$/.test(word.text) ? SHA : COLORS[word.kind],
  }));
}

export function stdinPaths(command: GitCommand): string[] | null {
  if (!command.input || !command.args.includes("--pathspec-file-nul")) return null;
  return command.input.split("\0").slice(0, -1);
}

/** Git sends a bounded patch preview with a line count. For raw patches,
 * count remaining newlines without allocating strings for the hidden lines. */
export function patchLines(input: string, total?: number): { kind: string; text: string }[] {
  const max = 16;
  const lines = [];
  let start = input.startsWith("@@") ? 0 : input.indexOf("\n@@") + 1;
  while (start < input.length && lines.length < max) {
    const end = input.indexOf("\n", start);
    const text = input.slice(start, end < 0 ? input.length : end);
    const kind = text.startsWith("@@") ? "at" : text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : "ctx";
    lines.push({ kind, text });
    start = end < 0 ? input.length : end + 1;
  }
  if (total === undefined) {
    total = lines.length;
    while (start < input.length) {
      total++;
      const end = input.indexOf("\n", start);
      if (end < 0) break;
      start = end + 1;
    }
  }
  if (total > max) lines[max - 1] = { kind: "ctx", text: `… ${total - max + 1} more lines` };
  return lines;
}

const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function visiblePath(pathspec: string): string {
  return JSON.stringify(pathspec.replace(/^:\(literal\)/, "")).replace(controls, (char) =>
    char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  );
}

/** These previews rely on Oxbow checking the stash list or supplying a patch. */
export function needsStashContext(commands: readonly GitCommand[]): boolean {
  return commands.some(({ args, input }) =>
    (args[0] === "reflog" && args[1] === "delete" && args.some((a) => a.startsWith("refs/stash@{"))) ||
    (args[0] === "apply" && args[1] === "--whitespace=nowarn" && args[2] === "-" && !!input));
}

export function commandsForCopy(commands: readonly GitCommand[]): string {
  if (needsStashContext(commands)) return "";
  const steps = commands.map(commandForCopy);
  const at = commands.findIndex((command) => command.pullTracking !== undefined);
  if (at < 0) return steps.join("\n");
  // The branch fetch and its integration are one operation. Stop before push or
  // submodule update if any part of the copied Pull fails.
  const { pullTracking, args } = commands[at];
  if (!pullTracking || commands[at - 1]?.args[0] !== "fetch") return "";
  steps.splice(at - 1, 2, pullForCopy(steps[at - 1], pullTracking, args.includes("--autostash")));
  return steps.join(" &&\n");
}

/** Match rebase_fetched_branch and is_backup_branch in oxbow-core. The preview
 * cannot know which commits a force-push will put into the replay range. */
function pullForCopy(fetch: string, tracking: string, autostash: boolean): string {
  const check = autostash ? "" : `
  changes=$(git --no-optional-locks status --porcelain --untracked-files=no --ignore-submodules=dirty) || exit 1
  test -z "$changes" || { echo 'Commit or stash your changes before pulling with rebase.' >&2; exit 1; }`;
  return `(
  tracking=${quoteGitArg(tracking)}${check}
  fork=$(git merge-base --fork-point "$tracking" HEAD) || fork=
  ${fetch} || exit 1
  tip=$(git rev-parse --verify 'FETCH_HEAD^{commit}') || exit 1
  remote=$(git show-ref --verify --hash "$tracking") || exit 1
  test "$remote" = "$tip" || { echo 'The tracking branch changed. Fetch and try again.' >&2; exit 1; }
  ${check}
  if git merge-base --is-ancestor HEAD "$tip"; then
    git merge --ff-only ${autostash ? "--autostash" : "--no-autostash"} "$tip"
  else
    test "$?" = 1 || exit 1
    base=$tip
    if test -n "$fork"; then
      git merge-base --is-ancestor "$fork" "$tip" || { test "$?" = 1 || exit 1; base=$fork; }
    fi
    refs=$(git for-each-ref --format='%(refname:strip=2)' --merged=HEAD --no-merged "$base" refs/heads/backup/ 'refs/heads/backup-*') || exit 1
    set -- ${autostash ? "--autostash" : "--no-autostash"}
    if printf '%s\\n' "$refs" | LC_ALL=C grep -Eq '^backup[/-].+-before-(reset|stack|delete|rebase)(-[+]?0*([2-9]|[1-9][0-9]+))?$'; then
      set -- "$@" --no-update-refs
    else
      test "$?" = 1 || exit 1
    fi
    git rebase "$@" --onto "$tip" "$base"
  fi
)`;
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

const MASK = "••••••";
/** Parts of an output line: masked secrets and commit ids get their own color. */
export function outputParts(text: string): { text: string; kind: "text" | "mask" | "sha" }[] {
  const out: { text: string; kind: "text" | "mask" | "sha" }[] = [];
  // A commit id stands alone, as in `7a6ce6d..d7855a5`; hex in a path or a word stays text.
  for (const piece of text.split(/(••••••|(?<![\w/-])[0-9a-f]{7,64}(?![\w/-]))/)) {
    if (!piece) continue;
    out.push({ text: piece, kind: piece === MASK ? "mask" : /^[0-9a-f]{7,64}$/.test(piece) && /\d/.test(piece) ? "sha" : "text" });
  }
  return out;
}
