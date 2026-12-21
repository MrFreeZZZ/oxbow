<script lang="ts">
  let { following, onclick, title }: { following: boolean; onclick: () => void; title?: string } = $props();
</script>

<button class="follow" role="switch" aria-checked={following} data-tooltip={title} {onclick}>
  Follow <span class={["switch", { on: following }]}><span class="knob"></span></span>
</button>

<style>
  .follow { display: flex; align-items: center; gap: var(--space-2); color: var(--text); }
  .switch {
    position: relative;
    width: 28px;
    height: 16px;
    border-radius: var(--radius-pill);
    background: var(--switch-off);
    transition: background-color 0.15s;
  }
  .switch.on {
    background: var(--accent);
  }
  .knob {
    position: absolute;
    left: 2px;
    top: 2px;
    width: 12px;
    height: 12px;
    border-radius: var(--radius-pill);
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s;
  }
  .switch.on .knob {
    transform: translateX(12px);
  }
</style>
