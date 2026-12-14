import { modelLabel } from '#lib/format/model.js';
import { LEGACY_DEFAULT, isCodexModel } from '#lib/runtime.js';
import type { ChatState } from '#lib/state/chats.svelte.js';
type Option = { value: string; label: string };
/** The choices, plus the current value when it is not among them (shown as is). */
export const withCurrent = (options: Option[], current: string | undefined): Option[] =>
  current && !options.some((o) => o.value === current)
    ? [{ value: current, label: current }, ...options]
    : options;

export function modelChoices(chat: ChatState, codex: boolean) {
  const header = chat.header;
  /** Each native session keeps its own model selection. */
  const ownModels = (chat.models ?? []).filter((m) => isCodexModel(m.value) === codex);
  /**
   * The model shown: the chat's own, else (none named, or Claude's `default`)
   * its runtime's default row; an older service's `default` row matches as is.
   */
  const shownModel =
    header.model && header.model !== LEGACY_DEFAULT
      ? header.model
      : (ownModels.find((m) => m.isDefault)?.value ?? header.model);
  const modelOptions = withCurrent(
    ownModels.map((m) => ({ value: m.value, label: m.displayName || m.value })),
    shownModel,
  ).map((option) => ({ ...option, label: modelLabel(option.label) }));
  const effortOptions = withCurrent(
    (ownModels.find((m) => m.value === shownModel)?.supportedEffortLevels ?? []).map((e) => ({
      value: e,
      label: e,
    })),
    header.effort,
  );
  // Without a named level, what the runtime said instead; an older service says nothing.
  const noEffortLabel =
    header.effortState === 'off'
      ? 'No effort'
      : header.effortState === 'custom'
        ? 'Custom effort'
        : header.effortState === 'default'
          ? 'Default effort'
          : 'Effort (unreported)';
  return { shownModel, modelOptions, effortOptions, noEffortLabel };
}
