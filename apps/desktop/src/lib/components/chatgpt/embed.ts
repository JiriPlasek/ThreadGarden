import { chatgpt, type ChatGPTBounds } from '#lib/native.js';

// Modals block the whole app. Other overlays only need the space they cover.
// The live region for notices stays mounted, so measure its children.
const modal = ':is([role="dialog"], [role="alertdialog"]):not([data-state="closed"])';
const floaters = [
  '[data-bits-floating-content-wrapper]',
  '[role="menu"]',
  '[role="tooltip"]',
  '.cm-tooltip',
  '[data-attachment-preview]',
  '[data-drag-ghost]',
  '.fixed[role="status"] > *',
].join(',');

const covered = (slot: DOMRect): boolean => {
  if (document.querySelector(modal)) return true;
  for (const element of document.querySelectorAll(floaters)) {
    const box = element.getBoundingClientRect();
    if (
      box.width > 0 &&
      box.height > 0 &&
      box.left < slot.right &&
      box.right > slot.left &&
      box.top < slot.bottom &&
      box.bottom > slot.top
    )
      return true;
  }
  return false;
};

// A tab move can remount the component while WebView2 is still starting.
// Serialise across mounts and skip intermediate positions during a drag.
let pending: Promise<void> = Promise.resolve();
let revision = 0;
const place = (bounds: ChatGPTBounds | null, failed: () => void) => {
  const request = ++revision;
  pending = pending.then(async () => {
    if (revision !== request) return;
    try {
      await chatgpt.embed(bounds);
    } catch {
      if (revision === request) failed();
    }
  });
};

export const syncChatGPT = (node: HTMLElement, failed: () => void) => {
  let last = '';
  let frame = 0;
  let disposed = false;

  const sync = () => {
    if (disposed) return;
    const slot = node.getBoundingClientRect();
    const { x, y, width, height } = slot;
    const visible =
      !document.hidden &&
      node.isConnected &&
      !node.closest('[hidden]') &&
      width >= 1 &&
      height >= 1 &&
      !covered(slot);
    const bounds = visible ? { x, y, width, height } : null;
    const key = JSON.stringify(bounds);
    if (key !== last) {
      last = key;
      place(bounds, failed);
    }
  };

  const schedule = () => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
  };
  // Minimize/restore and monitor changes can leave the CSS rectangle unchanged.
  const refresh = () => {
    last = '';
    sync();
  };
  const unlisten = chatgpt.watchWindow(refresh);
  const size = new ResizeObserver(sync);
  size.observe(node);
  const changes = new MutationObserver(schedule);
  changes.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributeFilter: ['hidden', 'style', 'class', 'role', 'data-state', 'open'],
  });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, true);
  sync();

  return {
    destroy: () => {
      disposed = true;
      cancelAnimationFrame(frame);
      changes.disconnect();
      size.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      void unlisten.then((stop) => stop());
      place(null, () => {});
    },
  };
};
