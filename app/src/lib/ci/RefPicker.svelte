<script lang="ts">
  import Icon from "../LucideIcon.svelte";
  import type { Popup } from "./view";
  import type { CiRef } from "./types";
  import { refOptions } from "./inputs";
  let { refs, reference = $bindable(), popup }: {refs: CiRef[]; reference: CiRef | null; popup: Popup} = $props();
  function choose(anchor: HTMLElement) {
    popup(anchor,"Ref",refOptions(refs).map(({ref,off})=>({
      kind:"item",label:ref.name,icon:ref.kind==="tag"?"tag":"git-branch",checked:reference === ref,
      off,detail:off?"This ref name is ambiguous.":undefined,run:()=>reference=ref
    })));
  }
</script>

<div class="field-row">
  <span class="field-label">Ref</span>
  <button class="button picker" aria-label={"Ref · "+(reference?.name || "Choose ref")} aria-haspopup="menu" onclick={e=>choose(e.currentTarget)}>
    <Icon name={reference?.kind==="tag"?"tag":"git-branch"} size={13}/>
    <span class="truncate">{reference?.name || "Choose a branch or tag…"}</span><Icon name="chevron-down" size={12}/>
  </button>
</div>
