<script lang="ts">
  import { lineKind } from "./confirm.svelte";
  import type { ConsoleLine } from "./console";
  import ConsoleMatch from "./ConsoleMatch.svelte";
  import type { Highlight } from "./consoleView";
  let { lines, numbers = false, wrap = true, marks, command }: {
    lines: ConsoleLine[]; numbers?: boolean; wrap?: boolean;
    marks?: Map<string, Highlight[]>; command?: number;
  } = $props();
  const MASK = "••••••";
  /** Parts of an output line: masked secrets and commit ids get their own color. */
  function parts(text: string): { text: string; kind: "text" | "mask" | "sha" }[] {
    const out: { text: string; kind: "text" | "mask" | "sha" }[] = [];
    // A commit id stands alone, as in `7a6ce6d..d7855a5`; hex in a path or a word stays text.
    for (const piece of text.split(/(••••••|(?<![\w/-])[0-9a-f]{7,40}(?![\w/-]))/)) {
      if (!piece) continue;
      out.push({ text: piece, kind: piece === MASK ? "mask" : /^[0-9a-f]{7,40}$/.test(piece) && /\d/.test(piece) ? "sha" : "text" });
    }
    return out;
  }
</script>

<div class="out mono selectable" class:numbers class:nowrap={!wrap}>
  {#each lines as line, i (i)}
    {@const kind = lineKind(line.t, !!line.e)}
    {@const ranges = marks?.get(command + ":" + i)}
    <div class="line" data-number={i + 1} class:hint={kind === "hint"} class:cut={/^⋯ \d+ more lines ⋯$/.test(line.t)}>
      {#if ranges}<ConsoleMatch text={line.t} marks={ranges} />{:else}{#each parts(line.t) as part, k (k)}<span class={part.kind}>{part.text}</span>{/each}{/if}
    </div>
  {/each}
</div>

<style>
  .mono { font-family: var(--term-font); }
  .out {
    margin: 4px 0 2px;
    padding-left: 14px;
    border-left: 2px solid var(--term-border);
    color: var(--term-out);
    font-size: var(--term-size);
    line-height: var(--term-line);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .out.nowrap { overflow-x: auto; white-space: pre; word-break: normal; }
  .out.numbers { padding-left: 0; border: 0; }
  .out:not(.nowrap) .line { content-visibility: auto; contain-intrinsic-block-size: auto 1lh; }
  .numbers .line { position: relative; padding-left: 5ch; min-height: 1lh; }
  .numbers .line::before {
    content: attr(data-number);
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 3ch;
    padding-right: 1ch;
    box-sizing: content-box;
    color: var(--text2);
    text-align: right;
    border-right: 1px solid var(--term-border);
    user-select: none;
    -webkit-user-select: none;
  }
  .out .hint {
    color: var(--term-hint);
  }
  .out .cut {
    color: var(--term-dim);
    font-style: italic;
  }
  .out .mask {
    color: var(--term-dim);
  }
  .out .sha {
    color: var(--term-sha);
  }
</style>
