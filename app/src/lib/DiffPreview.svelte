<script lang="ts">
  // The code preview: a small change drawn with the same code styles as the real diffs,
  // in the layout, context lines and word highlighting chosen above it.

  import { EMPTY_RANGES } from "./browseCodeSyntax";
  import { diffPreviewRanges, previewAbove, previewBelow, previewChange } from "./diffPreviewSample";
  import { diffSyntaxTheme, prefs } from "./prefs.svelte";
  import { diffInkRow, trackDiffBands } from "./diffInk.svelte";
  import { syntaxClass } from "./syntaxPaint";
  import { syntaxGeneration } from "./syntaxSlot.svelte";
  import { sameSyntaxLook, syntaxThemeKey } from "./diffSyntaxThemes";
  import { readSyntaxLines, type SyntaxLineRanges } from "./syntaxViewport";
  import { paintWithSyntax, wordRuns, type Piece } from "./syntax";

  type Line = { kind: "ctx" | "add" | "del" | "fold"; old?: number; new?: number; before: string; word?: string; after?: string };
  const first = 19;
  const change = first + previewAbove.length;
  const above = previewAbove.map((text, i): [number, string] => [first + i, text]);
  const below = previewBelow.map((text, i): [number, string] => [change + 1 + i, text]);
  const deleted: Line = { kind: "del", old: change, word: "10", ...previewChange };
  const added: Line = { kind: "add", new: change, word: "30", ...previewChange };
  const lineText = (line: Line) => line.before + (line.word ?? "") + (line.after ?? "");
  trackDiffBands();
  const wordsOn = $derived(prefs.get("oxbow.diff.wordHighlight"));
  const tone = (line: Line) => line.kind === "add" ? "added" : line.kind === "del" ? "removed" : "context";
  const selectedTheme = $derived(syntaxThemeKey(diffSyntaxTheme()));
  let syntax = $state<{ generation: number; theme: string | undefined; ranges: SyntaxLineRanges }>();
  $effect(() => {
    const theme = selectedTheme;
    const request = new AbortController();
    const generation = syntaxGeneration();
    let received = false;
    void readSyntaxLines("config.rs", [...previewAbove, lineText(deleted), ...previewBelow], request.signal, 2000, (_block, ranges) => {
      received = true;
      syntax = { generation, theme, ranges };
    }, undefined, theme).then(() => {
      if (!received && !request.signal.aborted) syntax = undefined;
    });
    return () => request.abort();
  });

  const preview = $derived.by((): Line[] => {
    const full = prefs.get("oxbow.diff.view") === "full";
    const context = full ? 3 : Math.min(3, prefs.get("oxbow.diff.contextLines"));
    const ctx = ([n, line]: [number, string]): Line => ({ kind: "ctx", old: n, new: n, before: line });
    const fold = (n: number): Line => ({ kind: "fold", before: `⋯  ${n} unchanged lines` });
    return [
      ...(full ? [] : [fold(18 + 3 - context)]),
      ...above.slice(3 - context).map(ctx),
      deleted,
      added,
      ...below.slice(0, context).map(ctx),
      ...(full ? [] : [fold(9 + 3 - context)]),
    ];
  });
  /** The preview Side by Side: the removed line faces the added one. */
  const previewRows = $derived.by(() => {
    const rows: { fold?: Line; left?: Line; right?: Line }[] = [];
    for (let i = 0; i < preview.length; i++) {
      const line = preview[i];
      if (line.kind === "fold") rows.push({ fold: line });
      else if (line.kind === "ctx") rows.push({ left: line, right: line });
      else if (line.kind === "del" && preview[i + 1]?.kind === "add") rows.push({ left: line, right: preview[++i] });
      else rows.push(line.kind === "del" ? { left: line } : { right: line });
    }
    return rows;
  });

  function pieces(line: Line) {
    const words = wordsOn && line.word ? [
      { text: line.before, changed: false },
      { text: line.word, changed: true },
      { text: line.after ?? "", changed: false },
    ] : null;
    const index = (line.old ?? line.new!) - first;
    const ranges = (syntax && syntax.generation === syntaxGeneration() && sameSyntaxLook(syntax.theme, selectedTheme) ? syntax.ranges(index) : undefined) ?? diffPreviewRanges[index];
    return paintWithSyntax(lineText(line), words, ranges ?? EMPTY_RANGES, null, false);
  }
</script>

{#snippet sourcePieces(parts: Piece[])}
  {#each parts as piece, i (i)}{const color = $derived(syntaxClass(piece))}{#if color}<span class={color}>{piece.text}</span>{:else}{piece.text}{/if}{/each}
{/snippet}

{#snippet source(line: Line)}
  <span class="src diff-ink diff-source">{#each wordRuns(pieces(line)) as run, i (i)}{#if run.word}<span class="diff-fragment">{@render sourcePieces(run.parts)}</span>{:else}{@render sourcePieces(run.parts)}{/if}{/each}</span>
{/snippet}

<div class={["preview", { "diff-indicators": prefs.get("oxbow.diff.renderIndicators") }]}>
  {#if prefs.get("oxbow.diff.layout") === "split"}
    {#each previewRows as row, i (i)}
      {#if row.fold}
        <div class="line fold first"><span class="fold">{row.fold.before}</span></div>
      {:else}
        <div class="pair">
          {#each [row.left, row.right] as line, s (s)}
            {#if line}
              <div class={["line half", line.kind, diffInkRow(tone(line)), { first: line.kind !== "ctx", last: line.kind !== "ctx" }]}>
                <span class="n code-line-number">{(s === 0 ? line.old : line.new) ?? ""}</span>
                {@render source(line)}
              </div>
            {:else}
              <div class="line half"></div>
            {/if}
          {/each}
        </div>
      {/if}
    {/each}
  {:else}
  {#each preview as line, i (i)}
    <div class={["line", line.kind, line.kind === "fold" ? "" : diffInkRow(tone(line)), {
      first: line.kind !== preview[i - 1]?.kind,
      last: line.kind !== preview[i + 1]?.kind,
    }]}>
      {#if line.kind === "fold"}
        <span class="fold">{line.before}</span>
      {:else}
        <span class="n code-line-number">{line.old ?? ""}</span>
        <span class="n code-line-number">{line.new ?? ""}</span>
        {@render source(line)}
      {/if}
    </div>
  {/each}
  {/if}
</div>

<style>
  .preview {
    --diff-gutter-gap: 12px;
    border-radius: var(--radius-l);
    background: var(--code-bg, var(--win));
    border: 0.5px solid var(--panel-border);
    padding: 6px 0 8px;
    font-family: var(--code-font);
    font-size: var(--code-size);
    line-height: var(--code-line);
    tab-size: var(--tab);
    color: var(--code-fg, var(--code));
    overflow: hidden;
  }

  .line {
    display: flex;
    align-items: center;
    min-height: var(--code-line);
    margin: 0 8px;
  }

  .line.first {
    margin-top: 2px;
  }

  .line.add {
    --diff-band: var(--diff-add-word, var(--add-word));
    background: var(--diff-add, var(--add));
  }

  .line.del {
    --diff-band: var(--diff-del-word, var(--del-word));
    background: var(--diff-del, var(--del));
  }

  .line.add.first,
  .line.del.first {
    border-top-left-radius: 9px;
    border-top-right-radius: 9px;
  }

  .line.add.last,
  .line.del.last {
    border-bottom-left-radius: 9px;
    border-bottom-right-radius: 9px;
  }

  .line.del + .line.add {
    margin-top: 3px;
  }

  /* Side by Side: the old side and the new side as two columns. */
  .pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 4px;
    margin: 0 8px;
  }

  .pair .line {
    margin: 0;
    min-width: 0;
    align-items: flex-start;
  }

  .pair .line.first {
    margin-top: 2px;
  }

  .half .n {
    padding-right: var(--diff-gutter-gap);
    width: 42px;
  }

  .half .src {
    min-width: 0;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .line.fold {
    margin-top: 4px;
    border-radius: var(--radius-m);
    background: var(--fold-bg, var(--field));
    color: var(--code-dim, var(--text2));
  }

  .line.fold:first-child {
    margin-top: 2px;
  }

  .fold {
    padding-left: 72px;
  }

  .n {
    width: 30px;
    flex-shrink: 0;
  }

  .n + .n {
    padding-right: var(--diff-gutter-gap);
    width: 42px;
  }

  .src {
    color: var(--line-ink, var(--code-fg, var(--code)));
    white-space: pre;
  }

</style>
