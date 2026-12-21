<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import YapMode from './YapMode.svelte';

  const { interaction } = useApp();
</script>

{#if interaction.yap}
  {#key interaction.yap}
    <YapMode session={interaction.yap} />
  {/key}
{/if}
