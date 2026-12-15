import { expect, it } from 'vitest';
import {
  CODEX_CATALOG_CAPABILITY,
  CODEX_GOAL_CAPABILITY,
  CODEX_REVIEW_CAPABILITY,
} from '@threadgarden/protocol';
import { codexCommand, codexCommands } from '../../src/lib/components/composer/codex-commands';

// Keep in sync with https://developers.openai.com/codex/cli/slash-commands/.
// A documented command should never accidentally become plain text for the model.
const actions = `agents apps archive clear compact copy cwd diff fork goal hooks init logout mcp
  mention model new permissions plan plugins ps pwd recap rename resume review skills status
  subagents usage`.split(/\s+/);
const guidance = `app approve btw cd config daemon daybreak debug-config delete exit experimental
  export fast feedback ide import keymap memories pet pets presets quit raw setup-default-sandbox
  side statusline stop theme title tui vim voice warnings worktree`.split(/\s+/);

const catalog = codexCommands(
  [{ name: 'compact', description: 'A skill named compact', argumentHint: '', skill: 'compact' }],
  {
    existing: true,
    team: false,
    paired: false,
    capabilities: [CODEX_GOAL_CAPABILITY, CODEX_REVIEW_CAPABILITY, CODEX_CATALOG_CAPABILITY],
  },
);

it('has an action, draft, or native command for each supported Codex shortcut', () => {
  for (const name of actions) {
    const command = codexCommand('/' + name, catalog);
    expect(command?.name).toBe(name);
    expect(command?.unavailable).toBeUndefined();
    if (name !== 'review' && name !== 'compact')
      expect(command?.control ?? command?.insert, name).toBeTruthy();
  }
  expect(codexCommand('/compact', catalog)?.skill).toBeUndefined();
});

it('explains unavailable CLI commands, and leaves paths and unrecognized words alone', () => {
  for (const name of guidance)
    expect(codexCommand('/' + name, catalog)?.unavailable, name).toBeTruthy();
  expect(codexCommand('/app/log.txt', catalog)).toBeUndefined();
  expect(codexCommand('/another-command', catalog)).toBeUndefined();
});
