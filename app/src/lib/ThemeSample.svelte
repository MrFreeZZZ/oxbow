<script lang="ts">
  // Settings › Appearance: a sample diff drawn by the real code view, in the chosen theme.

  import DiffView from "./DiffView.svelte";
  import { TEXT_CONTRAST } from "./themes";
  import type { FileDiff } from "./types";

  let { contrast }: { contrast: number } = $props();

  const sample: FileDiff[] = [{
    file: { path: "src/config.rs", oldPath: null, status: "modified", additions: 1, deletions: 1, binary: false },
    tooLarge: false,
    limited: false,
    old: null,
    new: null,
    hunks: [
      {
        header: "@@ -1,3 +1,3 @@",
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: "context", oldLine: 1, newLine: 1, text: "// Give up on a slow login", words: null },
          {
            kind: "removed",
            oldLine: 2,
            newLine: null,
            text: "const TIMEOUT: u64 = 10;",
            words: [
              { text: "const TIMEOUT: u64 = ", changed: false },
              { text: "10", changed: true },
              { text: ";", changed: false },
            ],
          },
          {
            kind: "added",
            oldLine: null,
            newLine: 2,
            text: "const TIMEOUT: u64 = 30;",
            words: [
              { text: "const TIMEOUT: u64 = ", changed: false },
              { text: "30", changed: true },
              { text: ";", changed: false },
            ],
          },
          { kind: "context", oldLine: 3, newLine: 3, text: 'const NAME: &str = "oxbow";', words: null },
        ],
      },
    ],
  }];
</script>

<div class="comparison">
  {#each [{ label: "Default", value: TEXT_CONTRAST.min }, { label: "Preview", value: contrast }] as { label, value } (label)}
    <section aria-label={label}>
      <h3>{label} <span>{value}%</span></h3>
      <div class="theme-sample" style:--code-contrast={value - TEXT_CONTRAST.min}>
        <DiffView diffs={sample} color={0} whole={false} onToggleWhole={() => {}} openable={false} tools={false} preview />
      </div>
    </section>
  {/each}
</div>

<style>
  .comparison {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
    gap: var(--space-3);
  }
  section {
    min-width: 0;
  }
  h3 {
    margin: 0 0 6px 6px;
    font-size: var(--text-small);
    font-weight: 600;
  }
  h3 span {
    margin-left: var(--space-1);
    color: var(--text2);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .theme-sample {
    border-radius: var(--radius-l);
    border: 0.5px solid var(--panel-border);
    padding-top: 8px;
    background: var(--win);
  }
</style>
