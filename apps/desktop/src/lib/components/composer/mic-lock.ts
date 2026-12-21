// Short dictation and Yap share one microphone across all panes.
let active: AbortController | undefined;

export const claimMic = () => {
  if (active) return undefined;
  active = new AbortController();
  return active;
};

export const releaseMic = (session: AbortController) => {
  if (active === session) active = undefined;
};
