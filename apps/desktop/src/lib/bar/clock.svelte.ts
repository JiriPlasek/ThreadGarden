const HALF_MINUTE_MS = 30_000;

/**
 * The time, moving on twice a minute while `ticking` says it is needed (a
 * countdown on show). Call it while a component is being set up: it stops with
 * the component.
 */
export const halfMinutes = (ticking: () => boolean = () => true): { readonly now: number } => {
  let now = $state(Date.now());
  $effect(() => {
    if (!ticking()) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), HALF_MINUTE_MS);
    return () => clearInterval(timer);
  });
  return {
    get now() {
      return now;
    },
  };
};
