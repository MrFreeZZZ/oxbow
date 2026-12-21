<script lang="ts">
  // The words of one command in a terminal block, colored. A subcommand or flag the dictionary
  // knows, a branch name and a SHA open a popover on click: what it means, or which commit it is.

  import type { Snippet } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { manual, meaning } from "./gitWords";
  import { type Look } from "./lens.svelte";
  import { tokens } from "./term";

  const scope = useRepoScope();
  const { lens } = scope;

  let { text, decorate }: { text: string; decorate?: Snippet<[string, number]> } = $props();

  const parts = $derived.by(() => {
    const list = tokens(text);
    const all = list.map((t) => t.word);
    const git = all[0]?.text === "git";
    let end = 0;
    return list.map((token) => {
      const { word } = token;
      let look: Look | null = null;
      if (word.kind === "sub" || word.kind === "flag") {
        const said = meaning(word, all);
        if (said) look = { kind: "word", word, meaning: said, manual: manual(all) };
      } else if (git && word.kind === "arg") {
        look = lens.find(word.text);
      }
      const gap = end;
      const offset = decorate ? text.indexOf(token.text, gap) : gap;
      end = offset + token.text.length;
      return { ...token, look, offset, gap };
    });
  });

  function open(event: MouseEvent, look: Look) {
    event.stopPropagation();
    lens.toggle(look, event.currentTarget as Element);
  }
</script>

{#snippet word(value: string, offset: number)}
  {#if decorate}{@render decorate(value, offset)}{:else}{value}{/if}
{/snippet}

{#each parts as part, k (k)}{#if decorate && part.offset > part.gap}
  {@render decorate(text.slice(part.gap, part.offset), part.gap)}
{/if}{#if part.look}{const look = $derived(part.look)}<button
      class="word"
      class:ref={look.kind !== "word"}
      style:color={part.color}
      class:bold={part.bold}
      aria-haspopup="dialog"
      onclick={(e) => open(e, look)}>{@render word(part.text, part.offset)}</button
    >{:else}<span style:color={part.color} class:bold={part.bold}>{@render word(part.text, part.offset)}</span>{/if}{#if !decorate}{" "}{/if}{/each}{#if decorate && parts.length}
  {const last = $derived(parts[parts.length - 1])}
  {const end = $derived(last.offset + last.text.length)}
  {#if end < text.length}{@render decorate(text.slice(end), end)}{/if}
{/if}

<style>
  .word {
    all: unset;
    /* A button is laid out as an inline block, which would take the hanging indent of the line. */
    text-indent: 0;
    cursor: pointer;
    white-space: pre-wrap;
    text-decoration: underline dotted;
    text-decoration-color: color-mix(in srgb, currentColor 40%, transparent);
    text-underline-offset: 3px;
    text-decoration-thickness: 1px;
    border-radius: var(--radius-xs);
  }
  .word:hover {
    text-decoration-color: currentColor;
    background: var(--term-button);
  }
  .word:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .bold {
    font-weight: 600;
  }
</style>
