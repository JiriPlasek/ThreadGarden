<script lang="ts">
  import { isPhone } from '#lib/native.js';
  import { checkClass, panelHeadingClass } from '#lib/settings/classes.js';
  import type { Form } from '#lib/settings/categories.js';

  /**
   * Settings → Notifications: when a chat asks for you, when one finishes, and
   * (the desktop's bottom bar only) a nudge to use an account that sits idle.
   */
  let { form = $bindable() }: { form: Form } = $props();
</script>

<section class="grid gap-3" aria-labelledby="settings-notifications">
  <h3 id="settings-notifications" class={panelHeadingClass}>Notifications</h3>
  <label class={checkClass}>
    <input type="checkbox" bind:checked={form.notifications} /> Notifications when a chat needs you
  </label>
  <label class={checkClass}>
    <input type="checkbox" bind:checked={form.notifyOnFinish} /> Notify when a chat finishes
  </label>
  {#if !isPhone}
    <div class="grid gap-0.5">
      <label class={checkClass}>
        <input
          type="checkbox"
          bind:checked={form.nudgeIdleAgents}
          aria-describedby="settings-nudge-idle-hint"
        /> Nudge me to use unused agents
      </label>
      <p id="settings-nudge-idle-hint" class="text-muted-foreground pl-6 text-xs">
        Idle accounts with usage left shake in the bottom bar.
      </p>
    </div>
  {/if}
</section>
