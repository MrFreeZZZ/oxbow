<script lang="ts">
  import CheckboxMark from "./CheckboxMark.svelte";

  let { on, some = false, label, title, disabled = false, placement = "row", onclick }: {
    on: boolean; some?: boolean; label: string; title: string; disabled?: boolean;
    placement?: "row" | "heading"; onclick: (event: MouseEvent) => void;
  } = $props();
</script>

<button class="tick" class:on class:some class:heading={placement === "heading"}
  role="checkbox" aria-checked={some ? "mixed" : on} tabindex="-1" aria-label={label}
  data-tooltip={title} {disabled} {onclick}>
  <CheckboxMark {on} {some} />
</button>

<style>
  .tick {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    padding: 0;
    border-radius: var(--radius-xs);
    display: flex;
  }
  .tick:disabled { opacity: 0.4; }
  .tick:not(.heading) {
    position: absolute;
    left: 4px;
    top: calc(50% - 7px);
  }
  .tick.heading { margin: 0 2px; }
</style>
