<script lang="ts">
  /**
   * A percentage, always in the room of its widest ("100%" in bold): a figure
   * that changes every few seconds never moves what stands beside it. The
   * bottom bar needn't measure it again either (`data-fixed`). Null: not read
   * yet.
   */
  let { percent }: { percent: number | null } = $props();
</script>

<span class="percent tabular-nums" data-fixed>{percent === null ? '—' : `${percent}%`}</span>

<style>
  .percent {
    display: inline-block;
  }
  /* Sets the width; takes no height and can't be seen. */
  .percent::after {
    display: block;
    height: 0;
    overflow: hidden;
    visibility: hidden;
    font-weight: 600;
    content: '100%';
  }
</style>
