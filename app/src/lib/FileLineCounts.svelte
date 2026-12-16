<script lang="ts">
  let { add, del, trimZero = false }: { add: number; del: number; trimZero?: boolean } = $props();
</script>

<span class="file-line-counts mono">{#if !trimZero || add > 0}<span class="add">+{add}</span>{/if}{#if (!trimZero || add > 0) && (!trimZero || del > 0)}{" "}{/if}{#if !trimZero || del > 0}<span class="del">−{del}</span>{/if}</span>

<style>
  .file-line-counts {
    display: inline-flex;
    gap: 6px;
    margin-inline-start: auto;
    flex: none;
    white-space: nowrap;
    font-size: var(--text-caption);
    text-align: right;
  }
  .file-line-counts > .add {
    color: var(--green);
  }
  .file-line-counts > .del {
    color: var(--red);
    inline-size: var(--file-deletion-width, 2ch);
  }
</style>
