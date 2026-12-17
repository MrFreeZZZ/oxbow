<script lang="ts" module>
  export type ImageMode = "2up" | "swipe" | "onion" | "difference";
  /** The way pictures are compared, kept for every picture until changed. */
  export const imageView = $state<{ mode: ImageMode }>({ mode: "2up" });
</script>

<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  // Two versions of a picture, the way GitHub and Kaleidoscope compare them: side by side,
  // a divider to swipe, one faded over the other, or their difference (black where nothing changed).

  import { useRepoScope } from "./repoScope";
  import { onDestroy, tick } from "svelte";
  import type { FileDiff, Source } from "./types";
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
  /** The stacked views draw both at the size of the newer one. */
  const ratio = $derived(after && after.height ? `${after.width} / ${after.height}` : "1");

  const scale = $derived.by(() => {
    if (!before || !after || !before.width || !after.width) return null;
    if (before.width === after.width && before.height === after.height) return null;
    const k = after.width / before.width;
    const word = k >= 1 ? `${+k.toFixed(1)}× bigger` : `${+(1 / k).toFixed(1)}× smaller`;
    return `Shown at the same size; the new one is ${word} in pixels.`;
  });

  function drag(event: PointerEvent) {
    const box = event.currentTarget as HTMLElement;
    const move = (e: PointerEvent) => {
      const r = box.getBoundingClientRect();
      swipe = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    };
    move(event);
    box.setPointerCapture(event.pointerId);
    box.onpointermove = (e) => e.buttons && move(e);
    box.onpointerup = () => (box.onpointermove = null);
  }

  const MODES: [ImageMode, string][] = [
    ["2up", "2-Up"],
    ["swipe", "Swipe"],
    ["onion", "Onion Skin"],
    ["difference", "Difference"],
  ];
</script>

{#snippet caption(label: string, side: Side, kind: "before" | "after")}
  <span class="cap {kind}">{label}</span>
  <span class="dims">{side.width}×{side.height} · {bytes(side.size)}</span>
{/snippet}

<div class="image" bind:this={box} style:min-height={kept && !before && !after ? `${kept}px` : null}>
  {#if both}
    <div class="modes" role="tablist" aria-label="Compare pictures">
      {#each MODES as [value, label] (value)}
        <button role="tab" aria-selected={mode === value} class:on={mode === value} onclick={() => (imageView.mode = value)}>{label}</button>
      {/each}
    </div>
  {/if}

  {#if error}
    <p class="note">Could not load the picture: {error}</p>
  {:else if huge}
    <p class="note">
      {huge.width.toLocaleString()} × {huge.height.toLocaleString()} pixels: too many to draw without asking.
      <button class="button mini" onclick={() => (anyway = true)}>Show Anyway</button>
    </p>
  {:else if !before && !after}
    <p class="note">{near ? "Loading…" : ""}</p>
  {:else if mode === "2up"}
    <div class="two">
      {#if before}
        <figure>
          <figcaption>{@render caption(after ? "Before" : "Deleted", before, "before")}</figcaption>
          <div class="frame checker"><img src={before.url} alt="Before" /></div>
        </figure>
      {/if}
      {#if after}
        <figure>
          <figcaption>{@render caption(before ? "After" : "Added", after, "after")}</figcaption>
          <div class="frame checker"><img src={after.url} alt="After" /></div>
        </figure>
      {/if}
    </div>
  {:else if before && after}
    <div class="stack-wrap">
      <div class="labels">
        <span class="cap before">Before</span>
        <span class="cap after">After</span>
      </div>
      {#if mode === "swipe"}
        <div class="stack checker swipe" style:aspect-ratio={ratio} onpointerdown={drag} role="slider" aria-label="Divider" aria-valuenow={Math.round(swipe)} tabindex="0"
          onkeydown={(e) => {
            if (e.key === "ArrowLeft") swipe = Math.max(0, swipe - 5);
            if (e.key === "ArrowRight") swipe = Math.min(100, swipe + 5);
          }}>
          <img src={before.url} alt="Before" />
          <img src={after.url} alt="After" style:clip-path="inset(0 0 0 {swipe}%)" />
          <span class="divider" style:left="{swipe}%"><span class="knob"><LucideIcon name="chevrons-left-right" size={15} /></span></span>
        </div>
        <p class="hint">Drag across the picture to move the divider.</p>
      {:else if mode === "onion"}
        <div class="stack checker" style:aspect-ratio={ratio}>
          <img src={before.url} alt="Before" />
          <img src={after.url} alt="After" style:opacity={onion / 100} />
        </div>
        <label class="slider">
          <span>Before</span>
          <input type="range" min="0" max="100" bind:value={onion} aria-label="Opacity of the new version" />
          <span>After</span>
        </label>
      {:else}
        <div class="stack black" style:aspect-ratio={ratio}>
          <img src={before.url} alt="Before" />
          <img src={after.url} alt="After" class="diff" />
        </div>
        <p class="hint">Black where nothing changed; the brighter a spot, the more it changed.</p>
      {/if}
    </div>
  {/if}
  {#if scale}<p class="hint">{scale}</p>{/if}
</div>

<style>
  .image {
    position: relative;
    padding: 8px 6px 4px;
    /* Holds a picture's place until it is read. */
    min-height: 120px;
  }
  .modes {
    display: flex;
    gap: 2px;
    width: max-content;
    margin: 0 0 12px auto;
    padding: 2px;
    border-radius: var(--radius-m);
    background: var(--field);
  }
  .modes button {
    height: 22px;
    padding: 0 10px;
    border-radius: var(--radius-s);
    font-size: var(--text-small);
    color: var(--text2);
  }
  .modes button.on {
    background: var(--win);
    color: var(--text);
    font-weight: 600;
    box-shadow: 0 0.5px 2px rgba(0, 0, 0, 0.12);
  }
  .two {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 14px;
  }
  figure {
    margin: 0;
    min-width: 0;
  }
  figcaption {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .cap {
    height: 18px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    font-size: var(--text-caption);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
  }
  .cap.before {
    background: var(--del-word);
    color: var(--red);
  }
  .cap.after {
    background: var(--add-word);
    color: var(--green);
  }
  .dims {
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .frame {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 220px;
    padding: 12px;
    border-radius: var(--radius-l);
    border: 1px solid var(--sep);
  }
  .frame img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  /* Transparent parts read as transparent, not as white. */
  .checker {
    background-color: var(--win);
    background-image:
      linear-gradient(45deg, var(--field) 25%, transparent 25%, transparent 75%, var(--field) 75%),
      linear-gradient(45deg, var(--field) 25%, transparent 25%, transparent 75%, var(--field) 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      8px 8px;
  }
  .stack-wrap {
    max-width: 360px;
    margin: 0 auto;
  }
  .labels {
    display: flex;
    justify-content: space-between;
    margin-bottom: 8px;
  }
  .stack {
    position: relative;
    width: 100%;
    max-height: 360px;
    border-radius: var(--radius-l);
    border: 1px solid var(--sep);
    overflow: hidden;
  }
  .stack img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .swipe {
    cursor: ew-resize;
    touch-action: none;
  }
  .divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    margin-left: -1px;
    background: var(--text);
    pointer-events: none;
  }
  .knob {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 22px;
    height: 22px;
    border-radius: var(--radius-pill);
    background: var(--win);
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text);
  }
  .black {
    background: #000;
  }
  .diff {
    mix-blend-mode: difference;
  }
  .slider {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 10px;
    font-size: var(--text-caption);
    color: var(--text2);
  }
  .slider input {
    flex-grow: 1;
  }
  .hint,
  .note {
    margin: 10px 0 0;
    text-align: center;
    font-size: var(--text-caption);
    color: var(--text2);
  }
</style>
