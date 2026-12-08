<script lang="ts">
  // How the second version of a commit differs from the first, from `git range-diff`: the old
  // version's change on the left, the new one's on the right. A line's tint is what the commit
  // does to it, as in any diff; the Steel bar marks the lines the two versions don't share.

  import { untrack } from "svelte";
  import { EMPTY_RANGES, syntaxLanguage } from "./browseCodeSyntax";
  import { interRows, sameFiles, seriesSyntaxPaths, wordDiff, type WordPiece } from "./series";
  import { seriesHighlight } from "./seriesHighlight";
  import { observeNear, scrollerOf } from "./Lazy.svelte";
  import { splitPath } from "./format";
  import { diffSyntaxTheme, prefs } from "./prefs.svelte";
  import { diffColors } from "./diffColors.svelte";
  import { syntaxThemeKey } from "./diffSyntaxThemes";
  import { diffInk, diffInkRow } from "./diffInk.svelte";
  import { wholeDiffTone, type DiffTone } from "./diffAppearance";
  import { wholeChangeLines } from "./diffRows";
  import { useRepoScope } from "./repoScope";
  import { paintWithSyntax, wordRuns, type Piece } from "./syntax";
  import { reactiveSlot } from "./syntaxSlot.svelte";
  import type { InterLine, InterSection } from "./types";

  const scope = useRepoScope();
  const selectedTheme = $derived(syntaxThemeKey(diffSyntaxTheme()));
  const wordHighlight = $derived(prefs.get("oxbow.diff.wordHighlight"));
  type SeriesRanges = ReturnType<typeof seriesHighlight>["ranges"];

  let {
    sections,
    before,
    after,
  }: {
    sections: InterSection[];
    /** The column heads: which commit each side is. */
    before: string;
    after: string;
  } = $props();

  const inkTable = diffInk(diffColors, undefined, scope.isActive);
  const hasSyntax = ({ parent, result }: ReturnType<typeof seriesSyntaxPaths>["old"]) =>
    !!(syntaxLanguage(parent) || syntaxLanguage(result));
  const shown = $derived(sections.filter((s) => s.changed || s.kind === "message").map((section) => {
    const paths = seriesSyntaxPaths(section);
    const old = section.kind === "file" && hasSyntax(paths.old);
    const next = section.kind === "file" && hasSyntax(paths.new);
    const whole = section.kind === "file" ? {
      old: wholeChangeLines(section.lines.filter(line => line.outer !== "new"), line => line.inner),
      new: wholeChangeLines(section.lines.filter(line => line.outer !== "old"), line => line.inner),
    } : undefined;
    return {
      section, paths, whole, old, new: next, rows: interRows(section.lines),
      syntax: old || next ? reactiveSlot<{ theme: string | undefined; ranges: SeriesRanges }>() : undefined,
    };
  }));
  const same = $derived(sameFiles(sections));
  const boldFileNames = $derived(prefs.get("oxbow.diff.boldFileNames"));

  function pieces(left: InterLine | null, right: InterLine | null): [WordPiece[] | null, WordPiece[] | null] {
    if (!left || !right || left === right || left.outer === "both") return [null, null];
    const [old, next] = wordDiff(left.text, right.text);
    return [old.some((w) => w.changed) ? old : null, next.some((w) => w.changed) ? next : null];
  }

  const title = (s: InterSection) => (s.kind === "message" ? "Message" : s.kind === "metadata" ? "Author" : s.title);
  /** git's note on a file's section, e.g. "(new)", kept apart from its path. */
  const note = (s: InterSection) => /\s(\([^)]*\))$/.exec(s.title)?.[1] ?? "";
  const path = (s: InterSection) => s.title.replace(/\s\([^)]*\)$/, "");

  type Card = typeof shown[number];
  const pending = new Set<Card>();
  const nearby = new Set<Card>();
  let active: { card: Card; request: AbortController } | undefined;

  function startNext() {
    if (active) return;
    const card = pending.values().next().value;
    if (!card?.syntax) return;
    pending.delete(card);
    const request = new AbortController();
    active = { card, request };
    const theme = untrack(() => selectedTheme);
    const coloring = seriesHighlight(card.section.lines, card.paths, reactiveSlot, { theme });
    card.syntax.value = { theme, ranges: coloring.ranges };
    void coloring.load(request.signal).finally(() => {
      active = undefined;
      startNext();
    });
  }

  let coloringTheme = untrack(() => selectedTheme);
  $effect(() => {
    if (selectedTheme === coloringTheme) return;
    coloringTheme = selectedTheme;
    untrack(() => {
      active?.request.abort();
      pending.clear();
      for (const card of nearby) {
        card.syntax!.value = undefined;
        pending.add(card);
      }
      startNext();
    });
  });

  function watch(card: Card) {
    return (el: Element) => {
      if (!card.syntax || !scope.isActive()) return;
      const clear = () => {
        nearby.delete(card);
        pending.delete(card);
        if (active?.card === card) active.request.abort();
        card.syntax!.value = undefined;
      };
      const stop = observeNear(el, scrollerOf(el), (near) => {
        if (near === nearby.has(card)) return;
        if (near) {
          nearby.add(card);
          pending.add(card);
          startNext();
        } else clear();
      });
      return () => {
        stop();
        clear();
      };
    };
  }
</script>

{#snippet ink(parts: Piece[], tone: DiffTone, prose: boolean)}
  {#each parts as piece, i (i)}{#if !prose && (piece.role || piece.style || piece.changed)}<span class={inkTable.token(tone, piece)}>{piece.text}</span>{:else}{piece.text}{/if}{/each}
{/snippet}

{#snippet half(line: InterLine | null, words: WordPiece[] | null, prose: boolean, card: Card, side: "old" | "new")}
  {@const tone = line?.inner === "added" || line?.inner === "removed"
    ? wholeDiffTone(line.inner, wordHighlight && (card.whole?.[side].has(line) ?? false)) : line?.outer !== "both" ? "series" : "context"}
  {@const code = !!line && !prose && line.inner !== "hunk" && line.inner !== "text"}
  <div class="half {line ? `k-${line.inner}` : 'empty'} {code ? diffInkRow(tone) : ''}" class:differs={line && line.outer !== "both"} class:prose>
    {#if line}
      {@const syntax = card.syntax?.value}
      {@const ranges = syntax && syntax.theme === selectedTheme && card[side] && line.text && (line.inner === "context" || line.inner === "added" || line.inner === "removed")
        ? syntax.ranges(line, side) : EMPTY_RANGES}
      <span class="text" class:diff-ink={code}>{#if words}{#each wordRuns(paintWithSyntax(line.text, words, ranges, null, false)) as run, i (i)}{#if run.word}<span class:diff-fragment={code} class:word={!code}>{@render ink(run.parts, tone, prose)}</span>{:else}{@render ink(run.parts, tone, prose)}{/if}{/each}{:else if ranges.length}{@render ink(paintWithSyntax(line.text, null, ranges, null, false), tone, prose)}{:else}{line.text || " "}{/if}</span>
    {/if}
  </div>
{/snippet}

<div class="inter {inkTable.scope}">
  <div class="cols background-sticky" aria-hidden="true">
    <span>Before <span class="mono">{before}</span></span>
    <span>After <span class="mono">{after}</span></span>
  </div>
  {#each shown as card (card.section)}
    {@const s = card.section}
    {@const prose = s.kind !== "file"}
    <section class="card" aria-label={title(s)} {@attach watch(card)}>
      <div class="card-head">
        {#if s.kind === "file"}
          {@const parts = splitPath(path(s))}
          <svg class="icon" viewBox="0 0 16 16"><path d="M4 2.5h5.5L12 5v8.5H4z" /></svg>
          <span class="path"><span class="dir">{parts.dir}</span><span class="file-name" class:bold={boldFileNames}>{parts.name}</span></span>
          {#if note(s)}<span class="note">{note(s).slice(1, -1)}</span>{/if}
        {:else}
          <svg class="icon" viewBox="0 0 16 16"
            ><path d={s.kind === "message" ? "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" : "M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.4 2.6-3.7 5-3.7s4.4 1.3 5 3.7"} /></svg
          >
          <b class="path">{title(s)}</b>
        {/if}
        <span class="grow"></span>
        {#if !s.changed}<span class="note">Same in both</span>{/if}
      </div>
      <div class="rows" class:code={!prose}>
        {#each card.rows as row, j (j)}
          {#if row.kind === "across"}
            <div class="across">{row.line.inner === "gap" ? "⋯" : `⋯ ${row.line.text}`}</div>
          {:else}
            {@const [left, right] = pieces(row.left, row.right)}
            <div class="row">
              {@render half(row.left, left, prose, card, "old")}
              {@render half(row.right, right, prose, card, "new")}
            </div>
          {/if}
        {/each}
      </div>
    </section>
  {/each}
  {#if same.length}
    <p class="same">
      Same change in both versions: {same.map((t) => t.replace(/\s\([^)]*\)$/, "")).join(", ")}
    </p>
  {/if}
  <div class="legend">
    <span><i class="key bar"></i>Differs between the versions</span>
    <span><i class="key add"></i>Added by the commit</span>
    <span><i class="key del"></i>Removed by the commit</span>
  </div>
</div>

<style>
  .inter {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: 0 var(--space-4) var(--space-4);
  }
  /* The two column heads stay as the sections scroll under them. */
  .cols {
    position: sticky;
    top: 0;
    z-index: 1;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 4px;
    padding: var(--space-2) 0 6px;
    background: var(--surface-sticky);
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
  }
  .cols > span {
    padding-left: 12px;
  }
  .mono {
    font-family: var(--mono);
    font-weight: 400;
    margin-left: 4px;
  }
  .card {
    border: 1px solid var(--sep);
    border-radius: var(--radius-l);
    overflow: hidden;
    background: var(--code-bg, var(--win));
  }
  .card-head {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 12px;
    background: var(--field);
    font-size: var(--text-small);
  }
  .card-head .icon {
    width: 14px;
    height: 14px;
    color: var(--icon);
    flex-shrink: 0;
  }
  .path {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .file-name.bold {
    font-weight: 600;
  }
  .dir {
    color: var(--text2);
  }
  .note {
    flex-shrink: 0;
    padding: 1px 8px;
    border-radius: var(--radius-pill);
    background: var(--win);
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .grow {
    flex-grow: 1;
  }
  .rows {
    padding: 4px 0;
    font-size: var(--text-small);
    line-height: 20px;
  }
  .rows.code {
    font-family: var(--code-font);
    font-size: var(--code-size);
    line-height: var(--code-line);
    tab-size: var(--tab);
    color: var(--code-fg, var(--code));
  }
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 4px;
  }
  .half {
    --diff-band: color-mix(in srgb, var(--accent) 22%, transparent);
    position: relative;
    padding: 0 10px 0 12px;
    min-width: 0;
  }
  .text.diff-ink { color: var(--line-ink, var(--code-fg, var(--code))); }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .half.k-added {
    --diff-band: var(--diff-add-word, var(--add-word));
    background: var(--whole-diff-layer, none) var(--diff-add, var(--add));
  }
  .half.k-removed {
    --diff-band: var(--diff-del-word, var(--del-word));
    background: var(--whole-diff-layer, none) var(--diff-del, var(--del));
  }
  .half.k-hunk,
  .half.k-text:not(.prose) {
    color: var(--text2);
  }
  /* No line on this side: soft hatching, as in Side by Side. */
  .half.empty {
    background: repeating-linear-gradient(-45deg, transparent 0 6px, color-mix(in srgb, var(--text2) 10%, transparent) 6px 7px);
  }
  /* A line only one version has: a Steel bar at its edge, its own words in a soft capsule. */
  .half.differs::before {
    content: "";
    position: absolute;
    left: 3px;
    top: 2px;
    bottom: 2px;
    width: 3px;
    border-radius: var(--radius-pill);
    background: var(--accent);
  }
  .half.differs.prose,
  .half.differs.k-context {
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .word {
    border-radius: var(--radius-s);
    padding: 1px 0;
    background: var(--diff-band);
  }
  .across {
    margin: 4px 0;
    padding: 0 12px;
    height: 22px;
    line-height: 22px;
    background: var(--fold-bg, var(--field));
    color: var(--code-dim, var(--text2));
    font-family: var(--font);
    font-size: var(--text-caption);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .same {
    margin: 0 4px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 16px;
    margin: 0 4px;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .legend span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .key {
    display: inline-block;
    width: 14px;
    height: 10px;
    border-radius: var(--radius-xs);
  }
  .key.bar {
    width: 3px;
    border-radius: var(--radius-pill);
    background: var(--accent);
  }
  .key.add {
    background: var(--diff-add-word, var(--add-word));
  }
  .key.del {
    background: var(--diff-del-word, var(--del-word));
  }
</style>
