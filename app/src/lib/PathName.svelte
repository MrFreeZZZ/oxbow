<script lang="ts">
  // A file's path in a list of files: the name always whole, the folders before it cut from the
  // front («…/lib/») when the row is too narrow. The row's tooltip gives the whole path.
  import { splitPath } from "./format";

  let { path, folders = true, grow = true, nameFirst = false, strong = false, oldName = null }: {
    path: string;
    folders?: boolean;
    grow?: boolean;
    nameFirst?: boolean;
    strong?: boolean;
    oldName?: string | null;
  } = $props();
  const p = $derived(splitPath(path));
</script>

<span class={["path-name", { grow, nameFirst }]}>
  <!-- Right to left so the ellipsis cuts the start; the marks keep the slashes where they are. -->
  {#if folders && p.dir}<span class="dir">{`‎${p.dir}‎`}</span>{/if}<span class={["file", { strong }]}>{#if oldName}{oldName}<span class="arrow">{" → "}</span>{/if}{p.name}</span>
</span>

<style>
  .path-name {
    min-width: 0;
    display: flex;
    white-space: nowrap;
    text-align: left;
  }
  .nameFirst { gap: var(--space-1); }
  .nameFirst .file { order: -1; }
  .strong { font-weight: 600; }
  .grow {
    flex-grow: 1;
  }
  .dir {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    direction: rtl;
  }
  .dir,
  .arrow {
    color: var(--text2);
    font-weight: 400;
  }
  .file {
    flex: 0 0 auto;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
