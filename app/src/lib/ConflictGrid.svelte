<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { tick, untrack, type Snippet } from "svelte";
  import ConflictCombine from "./ConflictCombine.svelte";
  import { combineLine, type Combination } from "./conflictCombine";
  import { decisionOrigins } from "./conflictReview";
  import { plate } from "./format";
  import Icon from "./LucideIcon.svelte";
  import type { ChangeSet, Text } from "@codemirror/state";
  import { columnDoc, alignRows, editResult, rowAtHeight, type Segment } from "./conflictColumns";
  import ConflictCode, { type LinePicker } from "./ConflictCode.svelte";
  import ConflictMap from "./ConflictMap.svelte";
  import ConflictSearch from "./ConflictSearch.svelte";
  import { changeMarks, columnHit, columns, findColumns, stepMark, type ChangeMark, type Column, type ColumnSearch, type SearchArea } from "./conflictNavigation";
  import type { Inspector, Version } from "./conflictAnalysis";
  import ConflictToolbar from "./ConflictToolbar.svelte";
  import { trackDiffBands } from "./diffInk.svelte";
  import type { CodeRange } from "./browseCodeSyntax";
  import type { ConflictRow } from "./conflictRows";
  import type { ConflictSide } from "./types";
  import { linesOf, partial, unresolved, markerStarts, stepIndex, type Decision, type Sides } from "./conflicts";
  import { addLines, checkLine, removeLines, takeBoth, choose, hasBoth, record, travel, type Snapshot, type Session } from "./conflictSession";
  import { pressed, saveResolution } from "./shortcuts";
  import { useRepoScope } from "./repoScope";

  let {
    rows,
    roles,
    target,
    review,
    reviewValue,
    whole,
    countText,
    textAt,
    moveText,
    deleted,
    path, stages,
    sides,
    colors,
    notes,
    picked,
    edits,
    change,
    stage,
    busy,
    base,
    baseText,
    numbers, loadBase,
    showBase = $bindable(),
    ink,
    draw,
    extras,
  }: {
    rows: ConflictRow[];
    roles: [string, string];
    target: string;
    review?: Snippet<[ColumnSearch | undefined]>;
    reviewValue?: string;
    whole?: Snippet<[Column]>;
    countText: number;
    textAt: number;
    moveText: (by: 1 | -1, index?: number) => boolean;
    deleted: ConflictSide | null;
    path: string;
    stages: string;
    sides: Sides;
    colors: number[];
    notes: string[];
    picked: Decision[];
    edits: Snapshot["edits"];
    change: (state: Snapshot) => void;
    stage: () => void;
    busy: boolean;
    base: boolean;
    baseText: string | null | undefined;
    numbers: (number | null)[];
    loadBase: () => void;
    showBase: boolean;
    ink: (side: Column, n: number, line: string) => readonly CodeRange[];
    draw: (side: Column, start: number, length: number) => void | (() => void);
    extras: Snippet;
  } = $props();

  const actionSize = 18;
  const finishHeight = 32;
  const gradientId = $props.id();
  const scope = useRepoScope();
  trackDiffBands();
  let viewport = $state<HTMLDivElement>();
  let active = $state(untrack(() => Math.max(0, picked.findIndex(unresolved))));
  let autoRow = $state(-1);
  let inspector = $state<Inspector | null>(null);
  let analysisSide = $state<Version>("base");
  let trigger = $state<HTMLButtonElement>();

  function closePanel() {
    showBase = false;
    const button = trigger;
    void tick().then(() => button?.focus({ preventScroll: true }));
  }

  function useBase(k: number) {
    if (!base || review || busy || active !== k || !blocks[k] || (deleted && baseText == null)) return;
    const choices = [...picked];
    choices[k] = "base";
    clearChecks(k);
    update({ choices, edits });
    closePanel();
    alignConflict(k);
  }

  function inspect(button: HTMLButtonElement, side: ConflictSide, view: Inspector["view"]) {
    trigger = button;
    inspector = { side, view, direct: true };
    showBase = true;
  }

  let listOpen = $state(false);
  const marks = $derived<ChangeMark[]>(review
    ? markerStarts(reviewValue ?? "").map((line, k) => ({ row: k, k, line: line + 1, status: "unresolved" as const }))
    : changeMarks(rows, picked, sides));
  const activeRow = $derived(autoRow >= 0 ? autoRow : rows.findIndex((r) => r.k === active));
  let editing = $state(-1);
  let session = $state.raw<Session>(untrack(() => ({ now: { choices: picked, edits }, past: [], future: [] })));
  const ours = $derived(sides.left === "ours" ? sides.leftLabel : sides.rightLabel);
  const theirs = $derived(sides.left === "theirs" ? sides.leftLabel : sides.rightLabel);
  const count = $derived(review ? countText : picked.filter(unresolved).length);
  const blocks = $derived(rows.filter((r) => r.k !== null));
  const auto = $derived(rows.filter((r) => r.origin).length);
  const display = $derived.by(() => {
    let start = 1;
    return rows.map((row, i) => {
      const d = row.k === null ? null : picked[row.k];
      const result = row.k === null ? (edits[i] ?? row.result) : (linesOf({ kind: "conflict", ...row }, d, sides) ?? []);
      const item = { row, d, result, start };
      start += result.length;
      return item;
    });
  });

  const choice = $derived(picked[active]);
  function orderOf(d: Decision) {
    if (d === "both") return sides.left === "ours" ? "oursThenTheirs" : "theirsThenOurs";
    return typeof d === "object" ? d?.order : undefined;
  }
  const order = $derived(orderOf(choice));
  const started = $derived(partial(choice));
  const resultPart = $derived(display[activeRow]);
  let checks = $state.raw<Record<string, number[]>>({});
  let anchor = $state.raw<{ key: string; index: number }>();
  let where = $state("end");
  const placement = $derived(where === "end" ? "At end" : where === "0" ? "At start"
    : "After line " + (resultPart.start + Number(where) - 1));
  const checked = (k: number, side: ConflictSide) => checks[k + side] ?? [];
  const lineCount = $derived(checked(active, "ours").length + checked(active, "theirs").length);
  const selection = $derived(lineCount > 0 && autoRow < 0 && !!resultPart);

  function clearChecks(k?: number, side?: ConflictSide) {
    const next = { ...checks };
    if (k !== undefined) {
      if (side !== "theirs") delete next[k + "ours"];
      if (side !== "ours") delete next[k + "theirs"];
    }
    checks = k === undefined ? {} : next;
    if (anchor && !checks[anchor.key]) anchor = undefined;
    where = "end";
  }

  function pickerFor(side: ConflictSide): LinePicker {
    return {
      enabled(k) {
        const d = picked[k];
        return !d || partial(d) || ((d === "left" || d === "right") && sides[d] !== side);
      },
      checked: (k, n) => checked(k, side).includes(n),
      toggle(k, index, shift) {
        if (busy || showBase || preview) return;
        if (active !== k) where = "end";
        active = k;
        autoRow = editing = -1;
        const key = k + side;
        const next = checkLine(checked(k, side), index, shift && anchor?.key === key ? anchor.index : undefined);
        checks = { ...checks, [key]: next };
        anchor = next.length ? { key, index } : undefined;
        if (!next.length) where = "end";
      },
    };
  }

  const combinations = $derived(base && !deleted && !whole && !review ? blocks.map(combineLine) : []);
  let preview = $state.raw<{ k: number; value: Combination; trigger: HTMLButtonElement }>();

  const previewValid = $derived(preview && !picked[preview.k] && combinations[preview.k]?.result === preview.value.result);
  $effect(() => {
    if (preview && !previewValid) closePreview();
  });

  function closePreview() {
    const opener = preview?.trigger;
    preview = undefined;
    void tick().then(() => opener?.focus({ preventScroll: true }));
  }

  function commitPreview() {
    if (!preview || busy || !previewValid) return;
    const { k, value } = preview;
    setDecision(k, { lines: [value.result], combined: true });
    closePreview();
    void tick().then(() => viewport?.querySelector<HTMLButtonElement>(`[data-k="${k}"] .clear-choice`)?.focus({ preventScroll: true }));
  }

  // Automatic conflict merging can also be requested from the file list.
  $effect(() => {
    const next = picked;
    if (session.now.choices !== next) {
      session = record(session, { choices: next, edits });
      untrack(() => clearChecks());
    }
  });

  function update(now: Snapshot, typing = false) {
    if (busy && !typing) return;
    if (!typing) editing = -1;
    where = "end";
    session = record(session, now);
    change(now);
  }

  function setDecision(k: number, value: Decision, side?: ConflictSide) {
    if (busy) return;
    const choices = [...picked];
    choices[k] = value;
    clearChecks(k, side);
    update({ choices, edits });
  }

  function undo(redo: boolean) {
    if (busy) return;
    editing = -1;
    clearAnchor();
    clearChecks();
    session = travel(session, redo);
    change(session.now);
  }

  function apply(side: ConflictSide | "both") {
    clearChecks();
    update({ choices: picked.map((d, k) => d ?? choose(blocks[k], null, side, sides)), edits });
  }

  function actionName(k: number, side: ConflictSide, verb: string) {
    const n = checked(k, side).length;
    const name = side === "ours" ? ours : theirs;
    return n ? `Add ${n} selected ${n === 1 ? "line" : "lines"} from ${name}` : verb + " " + name;
  }

  async function toggle(k: number, side: ConflictSide) {
    if (busy) return;
    const selector = `[data-k="${k}"] button.toggle[data-side="${side}"]`;
    const button = viewport?.querySelector(selector)?.getBoundingClientRect();
    const d = picked[k];
    const indexes = checked(k, side);
    const at = k === active && where !== "end" ? Number(where) : undefined;
    autoRow = -1;
    active = k;
    const next = partial(d) && !indexes.length && d.sources.includes(side) ? removeLines(d, side)
      : partial(d) || indexes.length ? addLines(blocks[k], d, sides, side, indexes, at)
      : choose(blocks[k], d, side, sides);
    setDecision(k, next, side);
    if (button) alignConflict(k, button.top + button.height / 2);
    await tick();
    viewport?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
  }

  function resolveBlock(i: number, k: number) {
    const d = picked[k];
    if (busy || !d) return;
    selectRow(i);
    if (partial(d)) setDecision(k, { lines: d.lines, origins: decisionOrigins(blocks[k], d, sides) });
    else if (hasBoth(d)) setDecision(k, takeBoth(blocks[k], orderOf(d) === "oursThenTheirs"));
  }

  function segments(side: Column): Segment[] {
    const middle = side === "result";
    const left = side === "ours";
    return rows.map((row, i) => {
      const remove = row.origin ? !middle && side !== row.origin : left && base;
      const other = row.origin
        ? remove
          ? row.result
          : row.origin === "ours"
            ? row.theirs
            : row.ours
        : row.k === null
          ? undefined
          : middle
            ? row.base
            : left
              ? row.theirs
              : row.ours;
      return {
        k: row.k,
        lines: side === "result" ? display[i].result : row[side],
        first: side === "result" ? display[i].start : row.first[side],
        tone: review || (!row.origin && row.k === null) ? "context" : remove ? "removed" : "added",
        other: review ? undefined : other,
      };
    });
  }

  // A Result keystroke must not rebuild either immutable source document.
  const currentDoc = $derived(columnDoc(segments("ours")));
  const incomingDoc = $derived(columnDoc(segments("theirs")));
  const resultDoc = $derived(columnDoc(segments("result"), editing));
  const documents = $derived({ ours: currentDoc, result: resultDoc, theirs: incomingDoc });

  let search = $state<ConflictSearch>();
  let query = $state("");
  let area = $state<SearchArea>("all");
  let matchCase = $state(false);
  // A new index invalidates a pending jump without retaining the old offsets.
  const scan = $derived({
    matches: findColumns(documents, query, matchCase, review ? reviewValue : undefined),
    generation: Symbol(),
  });
  const matches = $derived(scan.matches);
  let index = $state(0);
  let request = $state<symbol>();
  let serial = $state(0);
  const at = $derived(Math.min(index, matches[area].length - 1));
  const hit = $derived(columnHit(matches, area, at));

  function paint(side: Column): ColumnSearch | undefined {
    if (!query || (area !== "all" && area !== side)) return;
    return {
      offsets: matches[side], length: query.length,
      active: hit?.side === side ? hit.from : undefined,
      reveal: request === scan.generation ? serial : undefined,
    };
  }

  export function focusFind() {
    showBase = listOpen = false;
    search?.focus();
  }

  export function canStepFind() {
    return !whole && at >= 0;
  }

  function reveal(indexToShow: number) {
    navigation++;
    listOpen = showBase = false;
    index = indexToShow;
    request = scan.generation;
    serial++;
  }

  export function stepFind(by: 1 | -1) {
    if (canStepFind()) reveal(stepIndex(at, by, matches[area].length));
  }

  // The actual column width excludes both the native scrollbar and the change map.
  let columnsWidth = $state(0);
  let scrollLeft = $state(0);
  const center = $derived(columnsWidth / 2 - scrollLeft);

  let sizes = $state.raw<number[][]>([[], [], []]);
  let lineHeight = $state(19);
  function measure(column: number, heights: number[], line: number) {
    const old = sizes[column];
    if (line > 0) lineHeight = line;
    if (old.length === heights.length && heights.every((h, i) => h === old[i])) return;
    sizes = sizes.map((values, i) => (i === column ? heights : values));
  }
  const aligned = $derived.by(() => {
    const measured = columns.map((side, j) =>
      documents[side].parts.map((_, i) => {
        const starts = documents[side].starts;
        const count = starts[i + 1] - starts[i];
        return count ? sizes[j][i] || count * lineHeight : 0;
      }),
    );
    return alignRows(
      rows.map(row => row.k !== null),
      measured,
      lineHeight,
      rows.map(row => row.k !== null && partial(picked[row.k]) ? finishHeight : 0),
    );
  });

  function edit(before: Text, after: Text, changes: ChangeSet) {
    const next = editResult(documents.result, { choices: picked, edits }, before, after, changes,
      k => decisionOrigins(blocks[k], picked[k], sides));
    if (Object.keys(checks).length) {
      next.choices.forEach((d, k) => {
        if (d !== picked[k] && !partial(d)) clearChecks(k);
      });
    }
    editing = -1;
    update(next, true);
  }

  function selectRow(i: number) {
    if (editing !== i) editing = -1;
    const k = rows[i]?.k;
    if (k != null) {
      if (active !== k) where = "end";
      autoRow = -1;
      active = k;
    }
  }

  function selectBlock(event: MouseEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const stack = event.target.closest(".stack");
    if (!stack || !viewport?.contains(stack) || event.target.closest("button, .range-tools")) return;
    const i = rowAtHeight(aligned.heights, event.clientY - stack.getBoundingClientRect().top);
    const k = rows[i]?.k;
    if (k == null) return;
    selectRow(i);

    // A click in a spacer would otherwise put the caret on a neighbouring
    // context line. Let CodeMirror handle text selection on both sources.
    if (!event.target.closest(".pane.middle") || editing === i) return;
    if (picked[k]) return;
    event.preventDefault();
    stack.querySelector<HTMLButtonElement>(`[data-k="${k}"] .marker`)?.focus({ preventScroll: true });
  }

  function editBlock(i: number) {
    selectRow(i);
    editing = i;
  }

  function editOnEnter(event: KeyboardEvent, i: number) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    editBlock(i);
  }

  // Both side buttons sit at the row midpoint. Keep that point under the
  // pointer as Result grows or shrinks. Explicit navigation centers the row.
  let navigation = 0;
  function clearAnchor() {
    viewport?.style.removeProperty("--anchor-gap");
    viewport?.style.removeProperty("--anchor-height");
  }
  let realign: (() => void) | undefined;
  $effect(() => {
    // CodeMirror can refine wrapped heights after our animation frame.
    // Correct the new layout before the browser paints that frame.
    aligned.heights;
    untrack(() => realign?.());
  });

  function alignConflict(k: number, anchorY?: number, automatic = -1) {
    const ticket = ++navigation;
    if (anchorY === undefined) clearAnchor();
    let frames = 0;
    let stable = 0;
    function done() {
      if (realign === center) realign = undefined;
    }
    function center() {
      if (ticket !== navigation || !viewport?.isConnected || active !== k || autoRow !== automatic) return done();
      const selector = automatic < 0 ? `[data-k="${k}"]` : `[data-auto="${automatic}"]`;
      const row = viewport.querySelector(selector)?.getBoundingClientRect();
      const header = viewport.querySelector(".heads")?.getBoundingClientRect();
      if (!row || !header) return done();
      const bottom = viewport.getBoundingClientRect().top + viewport.clientHeight;
      let target = anchorY ?? (header.bottom + bottom) / 2;
      // Avoid scrolling the first line of a newly expanded result under the sticky header.
      if (anchorY !== undefined && row.height <= bottom - header.bottom) {
        target = Math.max(header.bottom + row.height / 2, Math.min(target, bottom - row.height / 2));
      }
      const midpoint = row.top + row.height / 2;
      const previous = viewport.scrollTop;
      const delta = Math.round(midpoint) - Math.round(target);
      if (!delta) return;
      let scroll = previous + delta;
      if (anchorY !== undefined) {
        // Keep all actions at the block midpoint. At a scroll boundary allow
        // just enough space above or below the file to keep that midpoint still.
        const gap = parseFloat(viewport.style.getPropertyValue("--anchor-gap")) || 0;
        scroll -= gap;
        viewport.style.setProperty("--anchor-gap", Math.max(0, -scroll) + "px");
        viewport.style.setProperty("--anchor-height", scroll > 0 ? viewport.clientHeight + scroll + "px" : "0px");
      }
      viewport.scrollTop = Math.max(0, scroll);
      if (viewport.scrollTop !== previous) stable = 0;
    }
    function frame() {
      if (realign !== center) return;
      stable++;
      center();
      if (++frames < 16 && stable < 4) requestAnimationFrame(frame);
      else done();
    }
    realign = center;
    void tick().then(frame);
  }

  function jumpTo(mark: ChangeMark) {
    where = "end";
    if (review) return moveText(1, mark.row);
    editing = -1;
    autoRow = mark.k === null ? mark.row : -1;
    if (mark.k !== null) active = mark.k;
    else showBase = false;
    alignConflict(active, undefined, autoRow);
    return true;
  }

  export function move(by: 1 | -1, all = false) {
    if (preview) return false;
    if (review) return moveText(by);
    if (whole || (!count && !all)) return false;
    const mark = stepMark(marks, activeRow, by, all);
    return mark ? jumpTo(mark) : false;
  }

  function keys(e: KeyboardEvent) {
    navigation++;
    if (!scope.isActive() || scope.confirm.request || e.isComposing || !viewport?.getClientRects().length) return;
    if (preview || listOpen || (e.target as HTMLElement)?.closest(".searchSlot,[role=menu]")) return;
    if (e.key === "Escape") {
      if (showBase) closePanel();
      else if (selection && !(e.target as Element)?.closest("select,.cm-content")) clearChecks(active);
      editing = -1;
      return;
    }
    if ((e.target as HTMLElement)?.closest("input,textarea,[role=dialog]")) return;
    const save = saveResolution(e),
      redo = pressed("redo", e);
    if (whole || (review && !save)) return;
    if (!save && !redo && !pressed("undo", e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (busy) return;
    if (save) {
      if (!count && !e.repeat) stage();
    } else undo(redo);
  }

  function outline(svg: SVGSVGElement) {
    const grid = svg.parentElement!;
    const marker = grid.querySelector(".strip, .result-fill")!;
    const bridge = grid.querySelector(".cell.middle")!;
    const sides = grid.querySelectorAll(".cell:not(.middle)");
    function draw() {
      const box = grid.getBoundingClientRect();
      const center = marker.getBoundingClientRect(),
        span = bridge.getBoundingClientRect();
      // Match the pixel boundaries of the CSS fills so translucent SVG edges
      // don't leave hairlines when the column width is a fractional third.
      const scale = window.devicePixelRatio;
      const x = (edge: number) => (Math.round(edge * scale) - Math.round(box.left * scale)) / scale;
      const a = x(span.left),
        b = x(center.left),
        c = x(center.right),
        d = x(span.right);
      const top = center.top - box.top + 0.5,
        bottom = center.bottom - box.top - 0.5;
      const w = box.width - 0.5;
      const [[lt, lb], [rt, rb]] = Array.from(sides, (cell) => {
        const bounds = cell.getBoundingClientRect();
        return [bounds.top - box.top + 0.5, bounds.bottom - box.top - 0.5];
      });
      grid.style.setProperty("--left-end", lb + 0.5 + "px");
      grid.style.setProperty("--left-start", lt - 0.5 + "px");
      grid.style.setProperty("--right-start", rt - 0.5 + "px");
      grid.style.setProperty("--right-end", rb + 0.5 + "px");
      const curve = (x: number, y: number, u: number, v: number) => `C${(x + u) / 2} ${y} ${(x + u) / 2} ${v} ${u} ${v}`;
      const [left, right, edge] = svg.querySelectorAll("path");
      left.setAttribute("d", `M${a} ${lt - 0.5} ${curve(a, lt - 0.5, b, top - 0.5)} V${bottom + 0.5} ${curve(b, bottom + 0.5, a, lb + 0.5)} Z`);
      right.setAttribute("d", `M${d} ${rt - 0.5} ${curve(d, rt - 0.5, c, top - 0.5)} V${bottom + 0.5} ${curve(c, bottom + 0.5, d, rb + 0.5)} Z`);
      edge.setAttribute(
        "d",
        `M9 ${lt} H${a} ${curve(a, lt, b, top)} H${c} ${curve(c, top, d, rt)} H${w - 8.5}
        a8.5 8.5 0 0 1 8.5 8.5 V${rb - 8.5} a8.5 8.5 0 0 1 -8.5 8.5
        H${d} ${curve(d, rb, c, bottom)} H${b} ${curve(b, bottom, a, lb)} H9
        a8.5 8.5 0 0 1 -8.5 -8.5 V${lt + 8.5} a8.5 8.5 0 0 1 8.5 -8.5 Z`,
      );
    }
    const observer = new ResizeObserver(draw);
    observer.observe(grid);
    observer.observe(marker);
    sides.forEach((cell) => observer.observe(cell));
    draw();
    return { destroy: () => observer.disconnect() };
  }
  let barHeight = $state(0);
  export function footerHeight() {
    return barHeight;
  }
</script>

<svelte:window onkeydowncapture={keys} onpointerdown={() => navigation++} onmousedowncapture={selectBlock} />
{#snippet finder()}
  <ConflictSearch bind:this={search} bind:text={query} bind:area bind:matchCase {roles} {ours} {theirs}
    {matches} {at} step={stepFind} changed={() => reveal(0)} />
{/snippet}
<ConflictToolbar
  {center} {finder} {marks} {jumpTo} {roles} bind:listOpen
  {path}
  {rows}
  {deleted}
  {count}
  total={review ? countText : blocks.length}
  position={review ? textAt : autoRow >= 0 ? -1 : active}
  {base}
  {baseText}
  active={review ? (countText === numbers.length ? textAt : -1) : autoRow < 0 ? active : -1}
  {numbers}
  bind:showBase bind:inspector bind:analysisSide bind:trigger {closePanel} {useBase} {picked} {stages} {busy}
  {auto}
  {move}
  {apply}
  {undo}
  {ours}
  {theirs}
  mode={whole ? "file" : review ? "text" : "blocks"}
  past={!!session.past.length}
  future={!!session.future.length}
  dirty={picked.some(d => d !== null) || !!Object.keys(edits).length}
  reset={() => { clearAnchor(); clearChecks(); update({ choices: picked.map(() => null), edits: {} }); }}
/>
<div class="body">
  <div class="scroll" bind:this={viewport} onscroll={() => scrollLeft = viewport?.scrollLeft ?? 0} onwheel={() => navigation++}>
    <div bind:clientWidth={columnsWidth} class="columns diff-indicators" style:--finish-height="{finishHeight}px">
      <div class="heads grid">
        {#each [ours, "Result", theirs] as title, k}
          <div
            class={["head", { result: k === 1, complete: k === 1 && !count }]}
            style:--lane={k === 1 ? (count ? "var(--orange)" : "var(--green)") : k === 0 ? "var(--conflict-current)" : "var(--conflict-incoming)"}
          >
            <section>
              <Icon name={k === 1 ? "pencil" : "git-branch"} size={15} /><strong data-tooltip={k === 1 ? "Result " + target : title} style:color={k === 1 ? plate(colors[0]) : undefined}
                >{k === 1 ? "Result " + target : title}</strong
              >
              {#if k !== 1}<span>{roles[k / 2]}</span>{/if}
            </section>
            {#if k !== 1}<div class="note" data-tooltip={notes[k / 2]}>{notes[k / 2]}</div>
            {:else if whole}<div class="note">Whole file</div>
            {:else if review}<div class="note">Review text</div>
            {:else if selection}
              <div class="note">
                {lineCount} {lineCount === 1 ? "line" : "lines"} selected{resultPart.result.length ? " · " + placement : ""}
              </div>
            {:else if started}<div class="note">Add lines or finish below</div>
            {:else if order}<div class="note info">{roles[order === "oursThenTheirs" ? 0 : 1]} <Icon name="arrow-right" size={13}/> {roles[order === "oursThenTheirs" ? 1 : 0]}</div>
            {:else if typeof choice === "object" && choice?.combined}<div class="note">Combined from both sides</div>
            {:else if !choice && !deleted}<div class="note">Select lines or take a block</div>
            {:else}<div class="note">{picked.length - count} of {picked.length} resolved</div>{/if}
          </div>
        {/each}
      </div>
      {#if review || whole}
        <div class="grid review">
          {#each columns as side}
            <div class={["cell", { middle: side === "result" }]}>
              {#if whole}
                {@render whole(side)}
              {:else if side === "result"}
                <div class="lines editor">{@render review?.(paint("result"))}</div>
              {:else}
                <div class="lines">
                  <ConflictCode
                    model={documents[side]} search={paint(side)}
                    label={side === "ours" ? ours : theirs}
                    draw={(from, length) => draw(side, from, length)}
                    ink={(n, line) => ink(side, n, line)}
                  />
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {:else}
        <div class="stack">
          <svg width="0" height="0" style="position: absolute" aria-hidden="true">
            <defs>
              {#each ["open", "resolved"] as state}
                {const fill = $derived(state === "open" ? "var(--orange-soft)" : "var(--result-fill)")}
                <linearGradient id="{gradientId}-{state}-left">
                  <stop offset="0" stop-color="var(--current-fill)" />
                  <stop offset="1" stop-color={fill} />
                </linearGradient>
                <linearGradient id="{gradientId}-{state}-right">
                  <stop offset="0" stop-color={fill} />
                  <stop offset="1" stop-color="var(--incoming-fill)" />
                </linearGradient>
              {/each}
            </defs>
          </svg>
          <div class="panes">
            {#each columns as side, j}
              <div class={["pane", { middle: side === "result" }]}>
                <ConflictCode
                  model={documents[side]} search={paint(side)}
                  label={side === "result" ? "Result" : side === "ours" ? ours : theirs}
                  gaps={aligned.gaps[j]}
                  picker={side === "result" || deleted ? undefined : pickerFor(side)}
                  measure={(heights, line) => measure(j, heights, line)}
                  draw={(from, length) => draw(side, from, length)}
                  ink={(n, line) => ink(side, n, line)}
                  onedit={side === "result" && !deleted ? edit : undefined}
                  onrow={side === "result" ? selectRow : undefined}
                  {viewport}
                  focusRow={side === "result" ? editing : -1}
                />
              </div>
            {/each}
          </div>
          {#each display as item, i}
            {const { row: r, d } = $derived(item)}
            {const k = $derived(r.k)}
            {const open = $derived(k !== null && !d)}
            {const hasResult = $derived(k !== null && !open)}
            {const resolved = $derived(k !== null && !unresolved(d))}
            <div class={["overlay", {
              spot: autoRow === i,
              change: k !== null,
              current: active === k && autoRow < 0,
              auto: !!r.origin,
              open,
              resolved,
              drafting: partial(d),
            }]} data-k={k} data-auto={r.origin ? i : undefined}>
              <div class="grid" style:height={aligned.heights[i] + "px"}>
                {#each columns as side, j}
                  {const middle = $derived(side === "result")}
                  {const left = $derived(side === "ours")}
                  {const part = $derived(documents[side].parts[i])}
                  {const empty = $derived(!part.lines.length && (!middle || (!open && editing !== i)))}
                  <div
                    class={["cell", part.tone, { middle, "diff-empty-side": empty && !(middle && hasResult), empty }]}
                    style:height={middle && open ? "100%" : (aligned.measured[j][i] || lineHeight) + "px"}
                  >
                    {#if middle && hasResult}
                      <div class={["result-fill", { "diff-empty-side": empty }]}></div>
                    {/if}
                    {#if middle && open && editing !== i}
                      {const value = $derived(combinations[k!])}
                      <div class="bridge">
                        <div class="strip">
                          <button
                            disabled={!!deleted}
                            class="marker"
                            aria-label="Select conflict {k! + 1}"
                            data-tooltip="Double-click or press Enter to edit"
                            onclick={() => selectRow(i)}
                            ondblclick={() => editBlock(i)}
                            onkeydown={(event) => editOnEnter(event, i)}><strong>CONFLICT</strong></button>
                          {#if value}
                            <button class="combine block-action toolbar-control" data-tooltip="Combine changes" aria-label="Combine changes for conflict {k! + 1}"
                              aria-haspopup="dialog" disabled={busy} onclick={(e) => { selectRow(i); loadBase(); preview = { k: k!, value, trigger: e.currentTarget }; }}>
                              <Icon name="git-merge" size={actionSize}/>
                            </button>
                          {/if}
                        </div>
                      </div>
                    {:else if deleted && (side === deleted || (middle && (d === "left" || d === "right") && sides[d] === deleted))}
                      <span class="missing">File deleted</span>
                    {:else if middle && empty && !deleted}
                      <button
                        class="empty-edit"
                        aria-label="Edit empty result at line {item.start}"
                        data-tooltip="Double-click or press Enter to edit"
                        onclick={() => (k === null ? editBlock(i) : selectRow(i))}
                        ondblclick={() => editBlock(i)}
                        onkeydown={(event) => editOnEnter(event, i)}
                      ></button>
                    {/if}
                    {#if middle && k !== null && d && !deleted}
                      {#if partial(d) || hasBoth(d)}
                        {const finish = $derived(partial(d))}
                        {const label = $derived(finish ? "Mark Block Resolved" : "Swap Order")}
                        <button class={["block-action toolbar-control", { finish, swap: !finish }]}
                          data-tooltip={label} aria-label="{label} · Conflict {k + 1}" disabled={busy}
                          onclick={() => resolveBlock(i, k)}>
                          <Icon name={finish ? "check" : "arrow-left-right"} size={finish ? 15 : actionSize} />
                          {#if finish}{label}{/if}
                        </button>
                      {/if}
                      {#if selection && active === k && item.result.length}
                        <label class="block-action range-tools" data-tooltip={"Insert selected lines · " + placement}>
                          <Icon name="list-plus" size={actionSize} />
                          <select aria-label="Insert selected lines" bind:value={where}>
                            <option value="end">At end</option>
                            <option value="0">At start</option>
                            {#each item.result.slice(0, -1) as _, n}
                              <option value={String(n + 1)}>After line {item.start + n}</option>
                            {/each}
                          </select>
                        </label>
                      {/if}
                    {/if}
                    {#if k === active && autoRow < 0 && side !== "result" && r.first[side] && r[side].length}
                      {const branch = $derived(left ? ours : theirs)}
                      <div class="inspect">
                        {#each (["History", "Blame"] as const) as action}
                          {const label = $derived(action + " · " + branch + " · Conflict " + (k + 1))}
                          <button class="toolbar-control" data-tooltip={label} aria-label={label} data-action={side + action}
                            onclick={(e) => { selectRow(i); inspect(e.currentTarget, side, action); }}>
                            <Icon name={action === "History" ? "history" : "user"} size={actionSize} />
                          </button>
                        {/each}
                      </div>
                    {/if}
                    {#if k !== null && side !== "result" && (d || (!deleted && editing !== i))}
                      {const manual = $derived(!partial(d) && (d === "base" || (d && typeof d === "object" && !d.order)))}
                      {const taken = $derived(partial(d) ? d.sources.includes(side) && !checked(k, side).length
                        : hasBoth(d) || d === (side === sides.left ? "left" : "right"))}
                      {const name = $derived(left ? ours : theirs)}
                      {const action = $derived(!d ? actionName(k, side, "Take") : d === "base" ? "Undo Base"
                        : manual ? "Undo edit" : taken ? "Remove " + name : actionName(k, side, "Add"))}
                      {#if deleted && d !== "base" ? taken : !manual || !left}
                        <button
                          class={["toggle", {
                            take: !d,
                            right: !d && !left,
                            "clear-choice": taken || !!manual,
                            "add-side": !!d && !taken && !manual,
                            fromLeft: left,
                          }]}
                          data-side={side}
                          aria-label={action + " for conflict " + (k + 1)}
                          data-tooltip={!d || manual ? action : action + (taken ? " from Result" : " to Result")}
                          onclick={() => toggle(k, side)}
                        >
                          <Icon name={taken || manual ? "x" : left ? "arrow-right" : "arrow-left"} size={actionSize} />
                        </button>
                      {/if}
                    {/if}
                  </div>
                {/each}
                {#if hasResult || (open && editing !== i)}
                  {#key open}
                    {const fill = $derived(gradientId + (resolved ? "-resolved" : "-open"))}
                    <svg class="contour" aria-hidden="true" {@attach fromAction(outline)}>
                      <path fill="url(#{fill}-left)" />
                      <path fill="url(#{fill}-right)" />
                      <path fill="none" stroke={hasResult || (active === k && autoRow < 0) ? "currentColor" : "none"} stroke-linejoin="round" />
                    </svg>
                  {/key}
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
  {#if preview && previewValid}
    <ConflictCombine value={preview.value} k={preview.k} {path} {roles} branches={[ours, theirs]}
      first={blocks[preview.k].first} baseLine={numbers[preview.k]} at={resultPart.start}
      apply={commitPreview} close={closePreview} {busy} />
  {/if}
  {#if !whole && !review && marks.length}
    <ConflictMap {marks} {activeRow} {roles} heights={aligned.heights} jump={jumpTo} {move} />
  {/if}
</div>
<footer bind:offsetHeight={barHeight}>
  {#if !whole && !review && !deleted}
    <span class="help">
      {#if selection}Use the arrow to add checked lines · Esc to clear
      {:else if started}Finish with Mark Block Resolved.
      {:else if order}Swap Order reverses the two sides in Result.
      {:else}Shift-click a checkbox to select a range.{/if}
    </span>
  {/if}
  {@render extras()}
  {#if !whole}
    <strong aria-live="polite" class={{ complete: !count }}
      >{count
        ? `Resolve ${count} ${count === 1 ? "conflict" : "conflicts"} to stage this file`
        : review
          ? "Review before staging"
          : "All conflicts resolved"}</strong
    >
    <button class={["button", { primary: !count }]} data-tooltip="Save and Stage" disabled={!!count || busy} onclick={stage}>Save and Stage</button>
  {/if}
</footer>

<style>
  .review .cell {
    padding: 0 8px;
    overflow-wrap: anywhere;
  }
  .review {
    min-height: 100px;
  }
  footer,
  section {
    display: flex;
    align-items: center;
  }
  footer {
    padding: 0 16px;
    flex-shrink: 0;
    color: var(--text2);
    font-size: 12px;
  }
  section strong {
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
  }
  .marker {
    border: 0;
    padding: 0;
    background: transparent;
    font: inherit;
    cursor: text;
  }
  .lines,
  .cell {
    min-height: var(--code-line);
  }
  .cell.empty.added,
  .cell.empty.removed {
    background-color: transparent;
  }
  .missing {
    color: var(--text2);
    font-style: italic;
    padding: 0 12px;
  }
  .marker:disabled {
    opacity: 1;
    cursor: default;
  }
  .editor :global(.box) {
    border-radius: 0;
  }
  .editor :global(.cm-editor) {
    background: transparent;
  }
  footer .button.primary:enabled {
    --theme-button-bg: var(--green);
    --theme-button-fg: var(--win);
  }
  footer strong {
    color: var(--orange);
    font-weight: 700;
    text-align: right;
  }
  footer strong.complete {
    color: var(--green);
  }
  footer .button {
    flex: none;
  }
  footer {
    justify-content: flex-end;
    gap: 12px;
    min-height: 50px;
    border-top: 1px solid var(--sep);
    border-bottom: 0;
  }
  .body { display: flex; flex: 1; min-height: 0; }
  .spot .grid { outline: 1px solid var(--text2); outline-offset: -1px; }
  .body :global(.column-hit) {
    background: #f9c64677;
    border-radius: 2px;
    box-shadow: inset 0 0 0 1px #cf9200;
  }
  .body :global(.current-hit) {
    background: #ffbf40;
    color: #221500;
    outline: 2px solid #ca7700;
  }
  .scroll {
    overflow: auto;
    /* A taller Result can introduce a scrollbar. Keep the side buttons under the pointer. */
    scrollbar-gutter: stable;
    flex: 1;
  }
  .columns {
    min-width: 720px;
    min-height: var(--anchor-height, 0px);
    padding-bottom: 24px;
    --source-fill: max(20%, var(--diff-bar-fill));
    --result-fill: var(--diff-add, var(--add));
    --current-fill: color-mix(in srgb, var(--conflict-current) var(--source-fill), transparent);
    --incoming-fill: color-mix(in srgb, var(--conflict-incoming) var(--source-fill), transparent);
  }
  .heads {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    position: sticky;
    top: 0;
    padding-top: var(--space-2);
    background: var(--win);
    z-index: 3;
    margin-bottom: calc(var(--code-line) + var(--anchor-gap, 0px));
  }
  .head:not(:first-child) {
    margin-left: calc(var(--space-1) / 2);
  }
  .head:not(:last-child) {
    margin-right: calc(var(--space-1) / 2);
  }
  .head {
    padding: 8px 12px 10px;
    overflow: hidden;
    font-size: 12px;
    color: var(--text2);
  }
  .head {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--lane) var(--diff-bar-border), transparent);
    border-radius: 9px;
  }
  .head:first-child, .change .cell:first-child:not(.empty) {
    background-color: var(--current-fill);
  }
  .head:last-child, .change .cell:nth-child(3):not(.empty) {
    background-color: var(--incoming-fill);
  }
  .head.result {
    background: var(--orange-soft);
  }
  .head.result.complete {
    background: var(--green-soft);
  }

  section {
    height: 24px;
    gap: 6px;
  }
  .inspect {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    right: 4px;
    display: flex;
    z-index: 2;
    --toolbar-control-height: var(--code-line);
  }
  .cell:first-child .inspect { right: 30px; }
  .inspect button {
    width: 23px;
    min-width: 0;
    padding: 0;
    color: var(--icon);
  }
  /* The midpoint can fall on any wrapped source line. */
  .panes .pane:not(.middle) :global(.cm-editor .cm-line.conflict-source) {
    padding-right: 54px;
    --diff-band: color-mix(in srgb, var(--source-lane) var(--conflict-word), transparent);
    --diff-edge: color-mix(in srgb, var(--source-lane) var(--diff-bar-border), transparent);
  }
  .panes .pane:not(.middle) :global(.cm-line.conflict-source::before) {
    content: none;
  }
  /* Bright syntax colors can disappear on top of two translucent layers. */
  .pane:not(.middle) :global(.conflict-source .diff-fragment .syntax-token) {
    color: light-dark(color-mix(in srgb, var(--syntax-color) 48%, black), color-mix(in srgb, var(--syntax-color) 68%, white));
  }
  .note {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 3px;
  }
  button:disabled {
    opacity: 0.42;
  }

  .columns {
    background: var(--text-diff-surface);
    --diff-gutter-gap: 10px;
    --gutter: calc(max(2, var(--digits)) * 1ch + 18px + var(--indicator-width));
  }
  .columns > div {
    margin-inline: 8px;
  }
  .stack {
    position: relative;
  }
  .panes {
    position: absolute;
    inset: 0 0 auto;
    display: flex;
    z-index: 1;
    pointer-events: none;
  }
  .pane {
    flex: 0 0 calc(100% / 3);
    min-width: 0;
    pointer-events: auto;
    font: var(--code-size)/var(--code-line) var(--code-font);
  }
  .pane:not(.middle) { position: relative; }
  /* Reserve the action lanes so toggling a choice never rewraps Result. */
  .pane.middle { padding-inline: 24px 22px; }
  .pane:first-child {
    --source-lane: var(--conflict-current);
    padding-left: 24px;
    padding-right: 26px;
  }
  .pane:last-child :global(.pick) { left: 31px; }
  .pane:last-child {
    --source-lane: var(--conflict-incoming);
    padding-left: 50px;
  }
  .overlay {
    pointer-events: none;
  }
  .overlay button {
    pointer-events: auto;
    z-index: 2;
  }
  .empty-edit {
    position: absolute;
    inset: 0;
    width: 100%;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: text;
  }
  .grid:not(.heads) {
    /* WebKit can retain the old grid row height when code wraps at a new width. */
    display: flex;

    position: relative;
  }
  .cell.added {
    background: var(--diff-add, var(--add));
    --diff-band: var(--diff-add-word, var(--add-word));
  }
  .cell.removed {
    background: var(--diff-del, var(--del));
    --diff-band: var(--diff-del-word, var(--del-word));
  }
  .change .grid,
  .auto .cell {
    align-self: start;
  }
  .auto .grid {
    border-radius: 9px;
  }
  .auto .cell {
    align-self: start;
  }
  .auto .grid {
    overflow: hidden;
  }
  .change {
    --taper: 42px;
    --tone: var(--orange);
    margin: 0;
    position: relative;
  }
  .resolved {
    --tone: var(--conflict-resolved);
  }
  .change .cell:first-child::before {
    content: "";
    position: absolute;
    left: -6px;
    top: 0;
    height: 100%;
    width: 3px;
    background: var(--tone);
    border-radius: 3px;
  }
  .current .cell:first-child::before {
    width: 4px;
  }

  .result {
    position: relative;
    overflow: visible;
  }
  .cell {
    display: flex;
    flex: 0 0 calc(100% / 3);
    min-width: 0;
    align-items: flex-start;
    color: var(--code-fg);
    font: var(--code-size)/var(--code-line) var(--code-font);
  }
  .cell.middle {
    background-color: transparent;
    position: relative;
  }
  .grid:not(.heads)::after {
    content: "";
    position: absolute;
    inset: 0 calc(100% / 3);
    pointer-events: none;
    border-left: 1px solid color-mix(in srgb, var(--conflict-current) var(--diff-bar-border), transparent);
    border-right: 1px solid color-mix(in srgb, var(--conflict-incoming) var(--diff-bar-border), transparent);
  }
  .cell.middle.added {
    background-color: var(--diff-add, var(--add));
  }
  .cell.middle.removed {
    background-color: var(--diff-del, var(--del));
  }
  .change .cell.middle {
    background: transparent;
  }
  .change .grid::after {
    border: 0;
    --left-edge: color-mix(in srgb, var(--conflict-current) var(--diff-bar-border), transparent);
    --right-edge: color-mix(in srgb, var(--conflict-incoming) var(--diff-bar-border), transparent);
    background:
      linear-gradient(var(--left-edge) 0 var(--left-start), transparent var(--left-start) var(--left-end), var(--left-edge) var(--left-end)) left /
        1px 100% no-repeat,
      linear-gradient(var(--right-edge) 0 var(--right-start), transparent var(--right-start) var(--right-end), var(--right-edge) var(--right-end))
        right / 1px 100% no-repeat;
  }
  .result-fill {
    position: absolute;
    inset: 0 var(--taper);
  }
  .result-fill:not(.diff-empty-side) {
    background: var(--result-fill);
  }
  .bridge {
    position: relative;
    align-self: stretch;
    width: 100%;
    display: grid;
    place-items: center;
    min-height: var(--code-line);
  }
  .strip {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    position: relative;
    width: calc(100% - 2 * var(--taper));
    height: var(--code-line);
    line-height: var(--code-line);
    background: var(--orange-soft);
    color: var(--tone);
  }
  .marker {
    grid-column: 2;
    cursor: pointer;
    color: inherit;
    line-height: var(--code-line);
  }
  .marker::before {
    content: "";
    position: absolute;
    inset: 0;
  }
  .strip .combine {
    position: relative;
    justify-self: start;
    margin-left: 6px;
  }
  .cell.middle > .block-action {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    left: 4px;
  }
  .cell.middle > .range-tools {
    left: auto;
    right: 4px;
    pointer-events: auto;
    z-index: 2;
  }
  .range-tools select {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
    width: 100%;
    height: 100%;
  }
  .overlay .block-action {
    display: grid;
    place-items: center;
    --toolbar-control-height: var(--code-line);
    height: var(--code-line);
    padding: 0;
    color: var(--icon);
    border-radius: var(--radius-xs);
    width: 24px;
    min-width: 0;
    cursor: pointer;
  }
  .cell.middle > .block-action.finish {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    top: auto;
    bottom: 4px;
    left: 50%;
    transform: translateX(-50%);
    width: max-content;
    height: calc(var(--finish-height) - 8px);
    padding: 0 10px;
    background: var(--win);
    color: var(--text);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--orange) 44%, transparent);
    font: 550 12px/1.2 var(--font);
    white-space: nowrap;
    border-radius: var(--radius-s);
  }
  .cell.middle > .block-action.finish:hover { background: var(--orange-soft); }
  .cell.middle > .block-action.finish:focus-visible { box-shadow: var(--focus-ring); }
  .drafting .cell.middle > .range-tools { top: calc((100% - var(--finish-height)) / 2); }
  .range-tools:hover { background: var(--hover-wash); }
  .overlay :is(.toolbar-control, .toggle):is(:focus-visible, .key-focus),
  .range-tools:focus-within {
    outline: none;
    background-color: color-mix(in srgb, var(--focus-color) 20%, transparent);
  }
  .marker strong {
    font-weight: 700;
  }
  .contour {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    color: var(--tone);
    pointer-events: none;
  }
  .change .cell:not(.middle) {
    align-self: center;
  }
  .change .cell:first-child {
    border-radius: 9px 0 0 9px;
  }
  .change .cell:nth-child(3) {
    border-radius: 0 9px 9px 0;
  }
  .change:not(.open) .cell.middle {
    align-self: center;
  }
  .resolved .contour {
    color: var(--conflict-resolved-border);
  }
  .current.resolved .contour {
    color: var(--conflict-resolved-active-border);
  }
  .drafting {
    --result-fill: var(--orange-soft);
  }
  .cell:first-child {
    padding-right: 26px;
  }
  .cell:nth-child(3) {
    padding-left: 26px;
  }
  .change .cell:not(.middle) {
    position: relative;
  }
  /* Use the same side gutter and hit area for Take, Add and Remove. */
  .toggle {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    left: 1px;
    display: grid;
    place-items: center;
    grid-template-rows: 100%;
    width: 25px;
    height: var(--code-line);
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 5px;
    box-shadow: none;
    background: transparent;
    color: var(--icon);
    cursor: pointer;
  }
  .toggle.fromLeft {
    left: auto;
    right: 1px;
  }
  .lines {
    position: relative;
    min-width: 0;
    flex: 1;
    user-select: text;
    cursor: text;
  }
  .help {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text2);
    font-size: 12px;
  }
  @container (max-width: 960px) {
    footer { flex-wrap: wrap; padding-block: 6px; gap: 7px; }
    .help { display: none; }
  }
  @container (max-width: 740px) { footer strong { font-size: 11px; } }
  .head section strong { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .head section > span, .head section :global(svg) { flex: none; white-space: nowrap; }
  .head .note { min-height: 17px; line-height: 17px; }
  .info { display: flex; align-items: center; gap: 6px; min-width: 0; }
</style>
