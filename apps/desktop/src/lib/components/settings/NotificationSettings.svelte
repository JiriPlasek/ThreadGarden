<script lang="ts">
  import { checkClass, panelHeadingClass } from '#lib/settings/classes.js';
  import type { Form } from '#lib/settings/categories.js';

  /** Settings → Notifications: when a chat asks for you, and when one finishes. */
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
</section>
