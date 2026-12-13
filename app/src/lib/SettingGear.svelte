<script lang="ts">
  import { GEAR } from "./settingsRows";

  let { label, on, open, changed = false }: { label: string; changed?: boolean; on: boolean; open: (button: HTMLButtonElement) => void } = $props();
</script>

<button
  type="button"
  class="setting-gear"
  class:on
  class:changed
  title={changed ? "Saved in settings.json" : undefined}
  aria-label="More actions for {label}{changed ? ', saved in settings.json' : ''}"
  aria-haspopup="menu"
  aria-expanded={on}
  onclick={(event) => open(event.currentTarget)}
>
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d={GEAR} /></svg>
</button>

<style>
  .setting-gear {
    width: 20px;
    height: 20px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-s);
    color: var(--text2);
    opacity: 0;
  }

  .setting-gear .icon {
    width: 14px;
    height: 14px;
    stroke-width: 1.3;
  }

  .setting-gear.changed {
    opacity: 1;
  }

  .setting-gear.changed:not(.on, :focus-visible, :hover) .icon {
    display: none;
  }

  .setting-gear.changed:not(.on, :focus-visible, :hover)::before {
    content: "";
    width: 6px;
    height: 6px;
    background: var(--accent-text);
    border-radius: var(--radius-pill);
  }

  .setting-gear.on,
  .setting-gear:focus-visible {
    opacity: 1;
  }

  .setting-gear.on {
    background: var(--field);
  }
</style>
