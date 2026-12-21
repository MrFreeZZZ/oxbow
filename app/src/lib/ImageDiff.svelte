<script lang="ts" module>
  export type ImageMode = "2up" | "swipe" | "onion" | "difference";
  /** The way pictures are compared, kept for every picture until changed. */
  export const imageView = $state<{ mode: ImageMode }>({ mode: "swipe" });
</script>

<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import LucideIcon from "./LucideIcon.svelte";
  // Two versions of a picture, the way GitHub and Kaleidoscope compare them: side by side,
  // a divider to swipe, one faded over the other, or their difference (black where nothing changed).

  import { useRepoScope } from "./repoScope";
  import { onDestroy, tick } from "svelte";
  import type { FileDiff, Source } from "./types";
  import { scrollerOf } from "./diffRows";
  import { imageZoomKey } from "./shortcuts";
  import { imageCanvas, imageFrame, middle, wheelZoomFactor, zoomStep, type ImageZoom } from "./imageZoom";
  import { bytes, imageType } from "./unusual";
  import { Urls, inTurn, loadPair, type Size } from "./pictures";

  const scope = useRepoScope();
  const { api } = scope;

  let { diff }: { diff: FileDiff } = $props();

  type Side = { url: string; width: number; height: number; size: number };
  let before = $state<Side | null>(null);
  let after = $state<Side | null>(null);
  let error = $state<string | null>(null);
  let swipe = $state(50);
  let onion = $state(50);
  /** The pictures are read once they come into view, and let go when scrolled far away. */
  let box = $state<HTMLDivElement>();
  let near = $state(false);
  /** The height the pictures took, kept while they are let go so the page does not jump. */
  let kept = $state(0);
  /** A side of too many pixels to draw without asking, until Show Anyway. */
  let huge = $state<{ width: number; height: number } | null>(null);
  let anyway = $state(false);
  let shownUrls: Urls | null = null;
  let shownKey: string | null = null;

  function clearPicture() {
    shownUrls?.close();
    shownUrls = null;
    shownKey = null;
    before = after = null;
  }

  onDestroy(clearPicture);

  $effect(() => {
    const el = box;
    if (!el) return;
    const coming = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) near = true;
    }, { rootMargin: "400px 0px" });
    const leaving = new IntersectionObserver((entries) => {
      if (near && entries.every((e) => !e.isIntersecting)) {
        kept = el.offsetHeight;
        near = false;
      }
    }, { rootMargin: "3000px 0px" });
    coming.observe(el);
    leaving.observe(el);
    return () => {
      coming.disconnect();
      leaving.disconnect();
    };
  });

  /** The size a picture is drawn at; one that can't be decoded draws at none. */
  async function decode(url: string): Promise<Size> {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {});
    return { width: img.naturalWidth, height: img.naturalHeight };
  }

  $effect(() => {
    const d = diff;
    const all = anyway;
    const key = JSON.stringify([d.file.path, ...[d.old, d.new].map((s) =>
      s && (s.kind === "blob" ? [s.kind, s.id] : [s.kind, s.path]),
    )]);
    if (key !== shownKey) clearPicture();
    if (!near) {
      clearPicture();
      return;
    }
    const type = imageType(d.file.path) ?? "application/octet-stream";
    let gone = false;
    const urls = new Urls();
    error = null;
    huge = null;
    const sources: [Source | null, Source | null] = [d.old, d.new];
    inTurn(() => loadPair(sources, type, all, urls, api.sourceBytes, decode), () => gone).then(
      (sides) => {
        if (!sides || gone) return;
        const big = sides.find((s) => !!s && !("url" in s));
        if (big) {
          urls.close();
          clearPicture();
          huge = big;
          return;
        }
        const [b, a] = sides as (Side | null)[];
        const previous = shownUrls;
        shownUrls = urls;
        shownKey = key;
        before = b;
        after = a;
        // Keep the displayed URLs valid until Svelte has installed the decoded replacements.
        void tick().then(() => previous?.close());
      },
      (err) => {
        if (!gone) {
          clearPicture();
          error = String(err);
        }
      },
    );
    return () => {
      gone = true;
      if (urls !== shownUrls) urls.close();
    };
  });

  const both = $derived(!!before && !!after);
  const mode = $derived(both ? imageView.mode : "2up");
  const MODES: [ImageMode, string][] = [
    ["2up", "2-Up"],
    ["swipe", "Swipe"],
    ["onion", "Onion Skin"],
    ["difference", "Difference"],
  ];
  const presets: [ImageZoom, string, string][] = [
    ["fit", "Fit", "Fit image (0)"],
    ["width", "Width", "Fit width"],
    [1, "100%", "Actual size (1)"],
  ];
  let manualZoom = $state<ImageZoom | null>(null);
  let center = $state({ ...middle });
  let width = $state(0);
  let availableHeight = $state(220);
  let toolsHeight = $state(0);
  let footerHeight = $state(0);
  const pair = $derived(both && mode === "2up");
  const overlay = $derived(both && !pair);
  const canvas = $derived(imageCanvas(before, after, pair));
  const paneWidth = $derived(Math.max(1, pair ? (width - 14) / 2 : width));
  const frame = $derived(imageFrame(canvas, {
    width: paneWidth,
    height: Math.max(1, availableHeight - toolsHeight - footerHeight - 26), // Captions above the picture.
  }, manualZoom, center));
  const sides = $derived([before, overlay ? null : after].filter((s): s is Side => !!s));
  // Keep the captions apart even for tiny icons or at the smallest zoom.
  const labelWidth = $derived(Math.min(paneWidth, Math.max(120, frame.visibleWidth)));
  const percent = $derived(Number((frame.scale * 100).toFixed(frame.scale < 0.01 ? 2 : 0)));
  const different = $derived(before && after && (before.width !== after.width || before.height !== after.height));

  // Measure the diff pane, not the window. Scrolling past a file must never resize it.
  function sizeViewer(node: HTMLElement) {
    const scroll = scrollerOf(node) ?? document.documentElement;
    const header = node.closest(".file")?.querySelector("header");
    const resize = () => {
      const room = scroll.clientHeight - (header?.offsetHeight ?? 0) - 24;
      availableHeight = Math.max(220, room);
      node.style.setProperty("--bar-gap", header ? getComputedStyle(header).paddingBottom : "0px");
    };
    const observer = new ResizeObserver(resize);
    observer.observe(scroll);
    if (header) observer.observe(header);
    resize();
    return { destroy: () => observer.disconnect() };
  }

  function preset(value: ImageZoom) {
    manualZoom = value;
    center = { ...middle };
  }

  function magnify(target: number, x?: number, y?: number) {
    const next = frame.zoomAt(target, x, y);
    manualZoom = next.scale;
    center = next.center;
  }

  function step(direction: number) {
    magnify(zoomStep(frame.scale, direction));
  }

  function wheel(event: WheelEvent & { currentTarget: HTMLElement }) {
    const factor = wheelZoomFactor(event, frame.visibleHeight);
    if (factor === null) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    magnify(frame.scale * factor,
      event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  }

  let drag = $state.raw<{ id: number; divider: boolean; move: (e: PointerEvent) => void } | null>(null);
  function start(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (event.button !== 0 || drag) return;
    const node = event.currentTarget;
    const divider = mode === "swipe" && (!frame.canPan || !!(event.target as Element).closest(".divider"));
    event.preventDefault();
    (divider ? node.querySelector<HTMLElement>(".divider") : node)?.focus({ preventScroll: true });
    if (!divider && !frame.canPan) return;
    const rect = node.getBoundingClientRect();
    const initial = frame;
    node.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId, divider,
      move(e) {
        if (divider) swipe = Math.min(100, Math.max(0, 100 * (e.clientX - rect.left) / rect.width));
        else center = initial.pan(e.clientX - event.clientX, e.clientY - event.clientY);
      },
    };
    drag.move(event);
  }

  function end(event: PointerEvent) {
    if (drag?.id === event.pointerId) drag = null;
  }

  function keys(event: KeyboardEvent) {
    const action = imageZoomKey(event);
    if (!action || (event.key === "Escape" && (manualZoom === null || manualZoom === "fit"))) return;
    event.preventDefault();
    if (action === "in" || action === "out") step(action === "in" ? 1 : -1);
    else preset(action === "fit" ? "fit" : 1);
  }

  function arrows(event: KeyboardEvent) {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const x = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const y = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!x && !y) return;
    event.preventDefault();
    if ((event.target as Element).matches(".divider")) {
      swipe = Math.max(0, Math.min(100, swipe + (x - y) * (event.shiftKey ? 10 : 1)));
    } else center = frame.pan(-48 * x, -48 * y);
  }

  function switchMode(event: KeyboardEvent & { currentTarget: HTMLElement }, index: number) {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = (index + (event.key === "ArrowLeft" ? -1 : 1) + MODES.length) % MODES.length;
    imageView.mode = MODES[next][0];
    event.currentTarget.parentElement?.querySelectorAll("button")[next].focus();
  }

  function dimensions(side: Side) {
    return `${side.width} × ${side.height}`;
  }
</script>

{#snippet caption(label: string, side: Side, kind: "before" | "after")}
  <span class="cap {kind}" data-tooltip="{dimensions(side)} · {bytes(side.size)}">{label}</span>
{/snippet}

<div class="image" bind:this={box} style:min-height={kept && !before && !after ? `${kept}px` : null}>
  {#if error}
    <p class="note">Could not load the picture: {error}</p>
  {:else if huge}
    <p class="note">
      {huge.width.toLocaleString()} × {huge.height.toLocaleString()} pixels: too many to draw without asking.
      <button class="button mini" onclick={() => (anyway = true)}>Show Anyway</button>
    </p>
  {:else if !before && !after}
    <p class="note">{near ? "Loading…" : ""}</p>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions (Local shortcuts for the focused comparison and its controls.) -->
    <div class="viewer" {@attach fromAction(sizeViewer)} role="group" aria-label="Image comparison" onkeydown={keys}>
      <div class="tools" bind:clientHeight={toolsHeight}>
        <div class="zoom">
          <div class="segmented" role="group" aria-label="Image size">
            {#each presets as [value, label, title]}
              <button aria-pressed={frame.zoom === value} data-tooltip={title} onclick={() => preset(value)}>{label}</button>
            {/each}
          </div>
          <button class="bar-button" aria-label="Zoom out" data-tooltip="Zoom out (−)" disabled={frame.scale <= frame.min} onclick={() => step(-1)}>
            <LucideIcon name="minus" size={15} />
          </button>
          <output aria-label="Zoom">{percent}%</output>
          <button class="bar-button" aria-label="Zoom in" data-tooltip="Zoom in (+)" disabled={frame.scale >= frame.max} onclick={() => step(1)}>
            <LucideIcon name="plus" size={15} />
          </button>
        </div>
        {#if both}
          <div class="segmented modes" role="radiogroup" aria-label="Compare pictures">
            {#each MODES as [value, label], i}
              <button role="radio" aria-checked={mode === value} tabindex={mode === value ? 0 : -1}
                onclick={() => (imageView.mode = value)} onkeydown={event => switchMode(event, i)}>{label}</button>
            {/each}
          </div>
        {/if}
      </div>
      <div class="stage" bind:clientWidth={width}>
        {#each sides as side}
          {const old = $derived(side === before)}
          {const label = $derived(old ? (both ? "Before" : "Deleted") : (both ? "After" : "Added"))}
          <div class="pane" style:width="{labelWidth}px">
            <div class={["labels", { overlay, tiny: frame.visibleWidth < 120 }]}>
              {@render caption(label, side, old ? "before" : "after")}
              <span class="dims">
                {dimensions(side)}{#if overlay && different && after} → {dimensions(after)}{:else if !overlay} · {bytes(side.size)}{/if}
              </span>
              {#if overlay && after}{@render caption("After", after, "after")}{/if}
            </div>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions (Arrow keys pan the focused picture.) -->
            <div class={["picture", {
              pan: frame.canPan,
              swipe: mode === "swipe",
              black: mode === "difference",
              moving: drag && !drag.divider,
              sliding: drag?.divider,
            }]}
              style:width="{frame.visibleWidth}px" style:height="{frame.visibleHeight}px"
              style:--iw="{frame.width}px" style:--ih="{frame.height}px"
              style:--x="{frame.left}px" style:--y="{frame.top}px"
              role="group" aria-label={overlay ? "Compare pictures" : label} tabindex="0"
              onwheel={wheel} onkeydown={arrows} onpointerdown={start}
              onpointermove={e => { if (drag?.id === e.pointerId) drag.move(e); }}
              onlostpointercapture={end} onpointercancel={end} onpointerup={end}>
              <img src={side.url} alt={label} draggable="false"
                style:width={pair ? `${side.width * frame.scale}px` : null}
                style:height={pair ? `${side.height * frame.scale}px` : null} />
              {#if overlay && after}
                <div class={["layer", { delta: mode === "difference" }]}
                  style:clip-path={mode === "swipe" ? `inset(0 0 0 ${swipe}%)` : null}
                  style:opacity={mode === "onion" ? onion / 100 : 1}>
                  <img src={after.url} alt="After" draggable="false" />
                </div>
                {#if mode === "swipe"}
                  <div class="divider" role="slider" aria-label="Divider" aria-valuenow={Math.round(swipe)} tabindex="0" style:left="{swipe}%">
                    <span><LucideIcon name="chevrons-left-right" size={15} /></span>
                  </div>
                {/if}
              {/if}
            </div>
          </div>
        {/each}
      </div>
      <footer bind:clientHeight={footerHeight}>
        {#if mode === "onion"}
          <label>Before<input type="range" min="0" max="100" bind:value={onion} aria-label="Opacity of the new version" />After</label>
        {:else}
          {#if mode === "difference"}Brighter areas show larger differences. {/if}
          {#if mode === "swipe"}{frame.canPan ? "Drag the handle to compare." : "Drag across the picture to compare."} {/if}
          {frame.canPan ? "Drag the image to pan. " : ""}Hold Ctrl and scroll to zoom.
        {/if}
      </footer>
    </div>
  {/if}
</div>

<style>
  .image {
    position: relative;
    min-height: 120px;
    container-type: inline-size;
  }
  .viewer {
    display: flex;
    flex-direction: column;
    padding: 0 6px;
    user-select: none;
  }
  .dims, footer, .note {
    color: var(--text2);
    font-size: var(--text-caption);
  }
  .dims {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .note {
    margin: 10px 0 0;
  }
  .tools, .zoom, .labels, footer, label {
    display: flex;
    align-items: center;
  }
  .tools {
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 6px;
    --tool-gap: 10px;
    padding: var(--tool-gap) 0 calc(var(--tool-gap) + var(--bar-gap, 0px));
  }
  .segmented {
    gap: 2px;
  }
  .segmented button {
    height: 22px;
    padding: 0 10px;
    font-size: var(--text-small);
  }
  .segmented button:is([aria-pressed=true], [aria-checked=true]) {
    background: var(--win);
    color: var(--text);
    font-weight: 600;
    box-shadow: 0 .5px 2px rgb(0 0 0 / 12%);
  }
  .zoom .segmented {
    margin-right: 8px;
  }
  .bar-button {
    width: 26px;
    height: 26px;
  }
  output {
    min-width: 44px;
    font-size: var(--text-small);
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  .stage {
    display: flex;
    gap: 14px;
    align-items: flex-start;
    justify-content: center;
  }
  .pane {
    flex: none;
  }
  .labels.overlay {
    justify-content: space-between;
  }
  .labels {
    gap: 8px;
    height: 18px;
    margin-bottom: 8px;
  }
  .labels.tiny:not(.overlay) {
    justify-content: center;
  }
  .labels.tiny .dims {
    display: none;
  }
  .cap {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    font-weight: 600;
  }
  .before {
    background: var(--del-word);
    color: var(--red);
  }
  .after {
    background: var(--add-word);
    color: var(--green);
  }
  .picture {
    margin: 0 auto;
    position: relative;
    isolation: isolate;
    overflow: hidden;
    border-radius: var(--radius-l);
    touch-action: none;
  }
  /* Transparent parts read as transparent, not as white. */
  .picture:not(.black) {
    background-color: var(--win);
    background-image:
      linear-gradient(45deg, var(--field) 25%, transparent 25%, transparent 75%, var(--field) 75%),
      linear-gradient(45deg, var(--field) 25%, transparent 25%, transparent 75%, var(--field) 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      8px 8px;
  }
  .black {
    background: #000;
  }
  .picture:focus-visible {
    box-shadow: var(--focus-ring);
    outline: none;
  }
  .picture img {
    position: absolute;
    width: var(--iw);
    height: var(--ih);
    max-width: none;
    left: calc(var(--x) + var(--iw) / 2);
    top: calc(var(--y) + var(--ih) / 2);
    transform: translate(-50%, -50%);
    object-fit: contain;
    pointer-events: none;
  }
  .layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .delta {
    mix-blend-mode: difference;
  }
  .swipe, .divider, .picture.sliding {
    cursor: ew-resize;
  }
  .pan {
    cursor: grab;
  }
  .picture.moving, .picture.moving .divider {
    cursor: grabbing;
  }
  .divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 26px;
    margin-left: -13px;
    display: grid;
    place-items: center;
    outline: none;
  }
  .divider::before {
    content: "";
    position: absolute;
    inset: 0 12px;
    background: white;
    box-shadow: 0 0 3px #0009;
  }
  .divider span {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: var(--radius-pill);
    background: var(--win);
    color: var(--text);
    box-shadow: 0 1px 4px #0006;
    display: grid;
    place-items: center;
  }
  .divider:focus-visible span {
    box-shadow: var(--focus-ring);
  }
  footer, .note {
    text-align: center;
    justify-content: center;
    white-space: normal;
  }
  footer {
    min-height: 26px;
    padding-top: 6px;
  }
  label {
    width: min(440px, 100%);
    gap: 8px;
  }
  input {
    flex: 1;
    min-width: 0;
    accent-color: var(--accent);
  }
  @container (max-width:555px) {
    .tools {
      justify-content: center;
      --tool-gap: 6px;
    }
    .segmented button {
      padding: 0 7px;
    }
  }
  @container (max-width:310px) {
    .segmented button {
      padding: 0 4px;
      font-size: var(--text-caption);
    }
    .dims {
      display: none;
    }
    .bar-button {
      width: 22px;
    }
    output {
      min-width: 35px;
    }
  }
</style>
