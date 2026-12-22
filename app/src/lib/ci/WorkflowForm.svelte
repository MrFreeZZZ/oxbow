<script lang="ts">
  import CheckboxMark from "../CheckboxMark.svelte";
  import Icon from "../LucideIcon.svelte";
  import type { WorkflowInput } from "./types";
  import type { Popup } from "./view";
  let { schema, values = $bindable(), popup }: {
    schema: WorkflowInput[]; values: Record<string,string>; popup: Popup;
  } = $props();
  function set(key: string, value: string) { values = {...values,[key]:value}; }
</script>

{#each schema as field (field.key)}
  {const value = $derived(values[field.key])}
  <div class="field-row">
    <span class="field-label truncate" data-tooltip={field.label}>{field.label}{field.required?" *":""}</span>
    {#if field.kind === "boolean"}
      <label class="check-row">
        <CheckboxMark on={value==="true"}>
          <input type="checkbox" aria-label={field.label} checked={value==="true"} onchange={e=>set(field.key,String(e.currentTarget.checked))}/>
        </CheckboxMark>
        <span class="muted">{value==="true"?"Enabled":"Disabled"}</span>
      </label>
    {:else if field.kind === "choice" || field.kind === "environment"}
      <button class="button picker" aria-haspopup="menu" aria-label={field.label+" · "+value}
        onclick={e=>popup(e.currentTarget,field.label,(field.required?field.options:["",...field.options]).map(option=>({
          kind:"item",label:option || "None",checked:value===option,run:()=>set(field.key,option)
        })))}>
        <span class="truncate">{value || "Choose…"}</span><Icon name="chevron-down" size={12}/>
      </button>
    {:else}
      <input class="text-input" autocomplete="off" spellcheck="false" aria-label={field.label} placeholder={field.key}
        {value} oninput={e=>set(field.key,e.currentTarget.value)}/>
    {/if}
  </div>
{/each}
