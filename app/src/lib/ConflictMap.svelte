<script lang="ts">
  import { markColor, markLabel, markPositions, type ChangeMark } from "./conflictNavigation";

  let { marks, activeRow, heights, roles, jump, move }: {
    marks: ChangeMark[];
    activeRow: number;
    heights: number[];
    roles: [string, string];
    jump: (m: ChangeMark) => void;
    move: (by: 1 | -1, all: boolean) => boolean;
  } = $props();

  const positions = $derived(markPositions(heights, marks));
  const active = $derived(marks.findIndex((m) => m.row === activeRow));
  let hover = $state(-1);

  function describe(m: ChangeMark) {
    const prefix = m.k === null ? "" : "Conflict " + (m.k + 1) + " · ";
    return prefix + markLabel(m, roles) + (m.line ? " · Line " + m.line : "");
  }

  // With many changes, two marks can occupy the same pixel. Pick the closest
  // center rather than letting the last button cover its neighbours.
  function nearest(event: MouseEvent) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const y = 100 * (event.clientY - box.top) / box.height;
    let lo = 0, hi = positions.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (y < (positions[mid] + positions[mid + 1]) / 2) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  function key(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") move(event.key === "ArrowDown" ? 1 : -1, true);
    else if (event.key === "Home") jump(marks[0]);
    else if (event.key === "End") jump(marks[marks.length - 1]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<button class="rail" aria-label="Change map" data-tooltip={describe(marks[hover] ?? marks[active] ?? marks[0])}
  onmousemove={(e) => hover = nearest(e)} onmouseleave={() => hover = -1} onkeydown={key}
  onclick={(e) => jump(marks[e.detail ? nearest(e) : Math.max(0, active)])}>
  {#each marks as mark, i}
    <span style:top={positions[i] + "%"} style:--mark={markColor(mark)} class:here={active === i} class:hover={hover === i}></span>
  {/each}
</button>

<style>
  .rail {
    position: relative;
    flex: none;
    width: 15px;
    margin-top: 55px;
    background: var(--side);
    border-left: 1px solid var(--sep);
    cursor: pointer;
    overflow: hidden;
    padding: 0;
  }
  span { position: absolute; inset-inline: 0; height: 14px; transform: translateY(-50%); pointer-events: none; }
  span::before { content: ""; display: block; margin: 5px auto; width: 9px; height: 4px; background: var(--mark); border-radius: 1px; }
  .here, .hover { z-index: 1; }
  .here::before, .hover::before { height: 7px; width: 13px; margin-block: 3.5px; }
  .here { outline: 1px solid var(--text2); outline-offset: -1px; border-radius: 3px; }
</style>
