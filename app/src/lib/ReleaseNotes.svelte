<script lang="ts">
  import { marked, type MarkedToken, type Token } from "marked";

  let { body, version, open }: { body: string; version: string; open: (url: string) => void } = $props();

  // Notes come from the update manifest. Render tokens as Svelte elements, never as HTML.
  function parse(text: string): Token[] {
    try {
      return marked.lexer(text, { gfm: true });
    } catch {
      return [{ type: "text", raw: text, text }];
    }
  }

  const tokens = $derived(parse(body));
  const repo = "https://github.com/MrFreeZZZ/oxbow/";
  function linkTitle(href: string) {
    if (!href.startsWith(repo)) return null;
    const path = href.slice(repo.length);
    if (!/^[\w./#-]+$/.test(path) || path.includes("..")) return null;
    if (path.startsWith("releases/download/")) {
      const prefix = `releases/download/v${version}/`;
      const file = path.slice(prefix.length);
      return path.startsWith(prefix) && file.startsWith(`Oxbow_${version}_`) && /^[\w.-]+$/.test(file) ? file : null;
    }
    return /^(?:issues|pull|commit|compare|releases\/tag|blob|tree)\//.test(path) || path === "releases" ? href : null;
  }
</script>

{#snippet content(items: Token[], depth = 0, context = "")}
  {#each items as item}
    {const token = $derived(item as MarkedToken)}
    {#if depth > 32}
      {token.raw}
    {:else if token.type === "heading"}
      <svelte:element this={`h${token.depth}`}>{@render content(token.tokens, depth + 1)}</svelte:element>
    {:else if token.type === "paragraph"}
      <p>{@render content(token.tokens, depth + 1)}</p>
    {:else if token.type === "table"}
      <div class="table-wrap">
        <table>
          <thead><tr>
            {#each token.header as cell}
              <th scope="col" style:text-align={cell.align}>{@render content(cell.tokens, depth + 1)}</th>
            {/each}
          </tr></thead>
          <tbody>
            {#each token.rows as row}
              <tr>
                {#each row as cell, column}
                  <td style:text-align={cell.align}>{@render content(cell.tokens, depth + 1, column ? row[0].text : "")}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if token.type === "list"}
      <svelte:element this={token.ordered ? "ol" : "ul"} start={token.start === "" ? undefined : token.start}>
        {#each token.items as entry}
          <li>{@render content(entry.tokens, depth + 1)}</li>
        {/each}
      </svelte:element>
    {:else if token.type === "checkbox"}
      {token.checked ? "☑ " : "☐ "}
    {:else if token.type === "blockquote"}
      <blockquote>{@render content(token.tokens, depth + 1)}</blockquote>
    {:else if token.type === "strong"}
      <strong>{@render content(token.tokens, depth + 1)}</strong>
    {:else if token.type === "em"}
      <em>{@render content(token.tokens, depth + 1)}</em>
    {:else if token.type === "del"}
      <del>{@render content(token.tokens, depth + 1)}</del>
    {:else if token.type === "link"}
      {const title = $derived(linkTitle(token.href))}
      {#if title}
        <button class="link" data-tooltip={title} aria-label={context ? `${token.text} for ${context}` : undefined}
          onclick={() => open(token.href)}>{@render content(token.tokens, depth + 1)}</button>
      {:else}
        {@render content(token.tokens, depth + 1)}
      {/if}
    {:else if token.type === "text" && token.tokens}
      {@render content(token.tokens, depth + 1)}
    {:else if token.type === "code"}
      <pre><code>{token.text}</code></pre>
    {:else if token.type === "codespan"}
      <code>{token.text}</code>
    {:else if token.type === "br"}
      <br />
    {:else if token.type === "hr"}
      <hr />
    {:else if "text" in token}
      {token.text}
    {/if}
  {/each}
{/snippet}

<article class="selectable">{@render content(tokens)}</article>

<style>
  article { font-size: var(--text-body); line-height: 1.45; overflow-wrap: anywhere; color: var(--text); }
  article :global(:is(h1, h2, h3, h4, h5, h6)) { font-size: var(--text-body); font-weight: 600; margin: var(--space-3) 0 var(--space-1); }
  article :global(:is(h1, h2)) { font-size: var(--text-heading); }
  article :global(:is(ul, ol)) { margin: 0; padding-inline-start: var(--space-5); }
  article :global(ul) { list-style: disc; }
  article :global(ol) { list-style: decimal; }
  li + li { margin-top: var(--space-1); }
  li::marker { color: var(--text2); }
  strong { font-weight: 600; }
  p, pre, blockquote { margin: var(--space-2) 0 0; }
  article :global(:first-child) { margin-top: 0; }
  blockquote { padding-left: var(--space-2); border-left: 2px solid var(--sep); color: var(--text2); }
  code { font: var(--text-small) var(--mono); background: var(--field); border-radius: var(--radius-xs); padding: 1px var(--space-1); }
  pre { white-space: pre-wrap; background: var(--field); border-radius: var(--radius-s); padding: var(--space-2); }
  pre code { background: none; padding: 0; }
  hr { border: 0; border-top: 1px solid var(--sep); margin: var(--space-3) 0; }
  .table-wrap { border: 1px solid var(--sep); border-radius: var(--radius-s); overflow: auto; }
  table { width: 100%; border-collapse: collapse; font-size: var(--text-small); text-align: left; }
  th { font-weight: 600; color: var(--text2); background: var(--panel); }
  th, td { padding: var(--space-1) var(--space-2); line-height: 18px; }
  td { border-top: 1px solid var(--sep); }
  th + th, td + td { border-left: 1px solid var(--sep); }
  th:nth-child(2):last-child { width: 32%; }
  .link { padding: 0; font: inherit; color: var(--accent-text); background: transparent; border: 0; border-radius: var(--radius-xs); cursor: pointer; overflow-wrap: anywhere; }
  .link:hover, .link:focus-visible { text-decoration: underline; text-underline-offset: 2px; }
</style>
