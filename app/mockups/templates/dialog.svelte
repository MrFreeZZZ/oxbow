<script>
  import Frame from "@preview/Frame.svelte";
  import { repository } from "@preview/fixtures.js";
  import TrustSheet from "@lib/TrustSheet.svelte";

  let { state: mode } = $props();
  let open = $state(true);
  let result = $state("");
  const findings = [{ kind: "hook", key: "hooks/pre-commit", value: "npm test", origin: ".git/hooks/pre-commit" }];
</script>

<Frame title="Repository" state={mode}>
  <button class="button" onclick={() => open = true}>Review trust…</button>
  <p role="status">{result}</p>
  {#if open}
    <TrustSheet name={repository.name} {findings} opening home="/demo"
      onAnswer={answer => { result = answer ?? "Canceled"; open = false; }} />
  {/if}
</Frame>
