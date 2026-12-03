<script lang="ts">
  import { offWattsFrom, waitSecondsFrom } from '#lib/power-setup.js';

  /**
   * The "off" line and the wait before switching on, as typed: the two fields
   * and their limits, shared by the power setup's Check step and the Power
   * section in Settings, so both accept the same values.
   */
  let {
    offWatts = $bindable(),
    minOffSeconds = $bindable(),
    idPrefix,
    disabled = false,
  }: { offWatts: string; minOffSeconds: string; idPrefix: string; disabled?: boolean } = $props();

  const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
</script>

<div class="grid grid-cols-2 gap-2">
  <div class="grid gap-1">
    <label for="{idPrefix}-off-watts" class="text-muted-foreground text-xs">Off below (W)</label>
    <input
      id="{idPrefix}-off-watts"
      class={fieldClass}
      inputmode="decimal"
      {disabled}
      bind:value={offWatts}
      aria-invalid={offWattsFrom(offWatts) === null}
    />
  </div>
  <div class="grid gap-1">
    <label for="{idPrefix}-wait" class="text-muted-foreground text-xs"
      >Wait before switching on (s)</label
    >
    <input
      id="{idPrefix}-wait"
      class={fieldClass}
      inputmode="numeric"
      {disabled}
      bind:value={minOffSeconds}
      aria-invalid={waitSecondsFrom(minOffSeconds) === null}
    />
  </div>
</div>
<p class="text-muted-foreground text-xs">
  The machine counts as off below that many watts. Off is 0.5 to 100 W; the wait is 10 to 600
  seconds.
</p>
