<script lang="ts">
  import Icon from "../LucideIcon.svelte";
  import type { Variable } from "./inputs";
  let {rows = $bindable()}: {rows: Variable[]} = $props();
  function update(i: number, patch: Partial<Variable>) {
    rows = rows.map((row,index)=>index===i ? {...row,...patch} : row);
  }
</script>

<div class="vars-head">
  <span>Variables</span>
  <button class="button mini text" disabled={rows.length >= 100} onclick={()=>rows=[...rows,{key:"",value:""}]}>
    <Icon name="plus" size={12}/>Add variable
  </button>
</div>
{#each rows as row,i}
  <div class="var-row">
    <input class="text-input" aria-label="Variable key" placeholder="KEY" autocomplete="off" spellcheck="false"
      value={row.key} oninput={e=>update(i,{key:e.currentTarget.value})}/>
    <input class="text-input" aria-label="Variable value" placeholder="value" autocomplete="off" spellcheck="false"
      value={row.value} oninput={e=>update(i,{value:e.currentTarget.value})}/>
    <button class="button mini icon-only" aria-label="Remove variable" onclick={()=>rows=rows.filter((_,index)=>index!==i)}>
      <Icon name="x" size={13}/>
    </button>
  </div>
{/each}
<div class="muted">Variable values may be visible to others in GitLab. Don’t enter secrets.</div>
