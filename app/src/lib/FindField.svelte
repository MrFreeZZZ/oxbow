<script lang="ts">
  import { useRepoScope } from "./repoScope";
  import { withKeys } from "./keys";
  import { combo } from "./shortcuts";
  // Find in file, in File History's toolbar: the text, a letter-case switch, which match is
  // current among how many, and arrows to the previous and next one.


  const scope = useRepoScope();
  const { nav } = scope;
  type FindModel = {
    find: typeof nav.find;
    found: typeof nav.found;
    pending?: boolean;
    findStep: (by: 1 | -1) => void | Promise<void>;
  };
  let { model = nav, label = "Find in file" }: { model?: FindModel; label?: string } = $props();

  let input = $state<HTMLInputElement>();
  const active = $derived(!!model.find.text);

  export function focus() {
    input?.focus();
    input?.select();
  }

  function clear() {
    model.find = { ...model.find, text: "" };
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      model.findStep(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (model.find.text) clear();
      else input?.blur();
    }
  }
</script>

<div class="field search-control" class:active>
  <svg class="icon glass" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
  <input
    bind:this={input}
    value={model.find.text}
    oninput={(e) => (model.find = { ...model.find, text: e.currentTarget.value })}
    onkeydown={onKey}
    placeholder={label}
    spellcheck="false"
    autocomplete="off"
    aria-label={label}
    title={withKeys(label, combo("find"))}
  />
  <button
    class="case"
    class:on={model.find.matchCase}
    onclick={() => (model.find = { ...model.find, matchCase: !model.find.matchCase })}
    aria-pressed={model.find.matchCase}
    aria-label="Match case"
    title={model.find.matchCase ? "Matching letter case" : "Ignoring letter case"}>Aa</button
  >
  {#if active}
    <span class="place" class:pending={model.pending} aria-live="polite" aria-busy={model.pending}>
      {model.found.count && model.found.at < 0 ? `– of ${model.found.count}` : model.found.count ? `${model.found.at + 1} of ${model.found.count}` : "None"}
    </span>
    <button class="arrow" onclick={() => model.findStep(-1)} disabled={!model.found.count} aria-label="Previous match" title={withKeys("Previous Match", "Shift+Enter")}>
      <svg class="icon" viewBox="0 0 16 16"><path d="M4.5 9.5 8 6l3.5 3.5" /></svg>
    </button>
    <button class="arrow" onclick={() => model.findStep(1)} disabled={!model.found.count} aria-label="Next match" title={withKeys("Next Match", "Enter")}>
      <svg class="icon" viewBox="0 0 16 16"><path d="M4.5 6.5 8 10l3.5-3.5" /></svg>
    </button>
    <button class="clear" onclick={clear} aria-label="Clear">×</button>
  {/if}
</div>

<style>
  .field {
    --search-focus-shadow: inset 0 0 0 0.5px var(--glass-border), var(--glass-shadow);
    width: 220px;
    flex-shrink: 1;
    min-width: 180px;
    --search-height: 34px;
    transition: width 0.15s ease;
  }
  .field.active {
    width: 300px;
  }
  .glass {
    flex-shrink: 0;
    color: var(--text2);
  }
  .case {
    height: 22px;
    padding: 0 6px;
    border-radius: var(--radius-s);
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    flex-shrink: 0;
  }
  .case:hover {
    background: var(--field);
  }
  .case.on {
    background: var(--side-sel);
    color: var(--text);
  }
  .place {
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    padding: 0 2px;
  }
  .place.pending { visibility: hidden; }
  .arrow {
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
  }
  .arrow:disabled {
    opacity: 0.35;
  }
  .arrow:not(:disabled):hover {
    background: var(--side-sel);
  }
</style>
