import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  ActionCenterProvider,
  ActionStatusCard,
  AgentActionButton,
  NEW_PROJECT_ACTION,
  actionCatalogues,
  findMissingActionKeys,
  translateAction,
} from '../src/actions/index.js';
import type { ActionApi } from '../src/actions/api.js';
import type { TrackedAction } from '../src/actions/store.js';
import { CommandBox } from '../src/command/index.js';
import {
  commandCatalogues,
  findMissingCommandKeys,
  translateCommand,
} from '../src/command/messages.js';

/**
 * Action cards, agent buttons and command box first paints (task
 * P12.09): every string comes from the action and command catalogues
 * in both languages, and the action card shows plan, progress,
 * result and the undo button for each version.
 */

const UNUSED_API: ActionApi = {
  proposeCommand: () => Promise.resolve([]),
  dispatchAction: () => Promise.reject(new Error('A static render must not dispatch.')),
  confirmAction: () => Promise.reject(new Error('A static render must not confirm.')),
};

/**
 * Builds one tracked action for card renders.
 *
 * @param overrides - Fields to set on the action.
 * @returns The tracked action.
 */
function trackedAction(overrides: Partial<TrackedAction> = {}): TrackedAction {
  return {
    id: 'action-1',
    name: 'new-project',
    state: 'running',
    input: { name: 'Demo Series' },
    plan: {
      summary: 'Create the project.',
      steps: [{ action: 'create-project', input: { name: 'Demo Series' }, reason: 'Make it.' }],
    },
    progress: [{ stage: 'step', message: 'Creating project.', done: 1, total: 1 }],
    versions: [],
    undoneVersionIds: [],
    result: null,
    agentRunId: 'run-1',
    ...overrides,
  };
}

describe('action and command message catalogues', () => {
  it('has no key missing in either language, with no dash characters', () => {
    expect(findMissingActionKeys(actionCatalogues.en, actionCatalogues.fa)).toEqual([]);
    expect(findMissingActionKeys(actionCatalogues.fa, actionCatalogues.en)).toEqual([]);
    expect(findMissingCommandKeys(commandCatalogues.en, commandCatalogues.fa)).toEqual([]);
    expect(findMissingCommandKeys(commandCatalogues.fa, commandCatalogues.en)).toEqual([]);
    for (const key of Object.keys(actionCatalogues.en) as (keyof typeof actionCatalogues.en)[]) {
      expect(translateAction('fa', key), key).not.toBe(translateAction('en', key));
      expect(translateAction('fa', key), key).not.toMatch(/[—–]/u);
      expect(translateAction('en', key), key).not.toMatch(/[—–]/u);
    }
    for (const key of Object.keys(commandCatalogues.en) as (keyof typeof commandCatalogues.en)[]) {
      expect(translateCommand('fa', key), key).not.toBe(translateCommand('en', key));
      expect(translateCommand('fa', key), key).not.toMatch(/[—–]/u);
      expect(translateCommand('en', key), key).not.toMatch(/[—–]/u);
    }
    expect(translateAction('en', 'actions.undo')).toBe('Undo');
    expect(translateAction('fa', 'actions.undo')).not.toBe('Undo');
  });
});

describe('CommandBox render', () => {
  it('shows the labelled input, placeholder and shortcut hint in English and Persian', () => {
    const english = renderToStaticMarkup(
      createElement(
        ActionCenterProvider,
        { api: UNUSED_API },
        createElement(CommandBox, { language: 'en', context: { projectId: 'p-1' } }),
      ),
    );
    expect(english).toContain('data-testid="command-box"');
    expect(english).toContain('data-testid="command-input"');
    expect(english).toContain('Ask for a change on this page');
    expect(english).toContain('Ctrl K');
    const persian = renderToStaticMarkup(
      createElement(
        ActionCenterProvider,
        { api: UNUSED_API },
        createElement(CommandBox, { language: 'fa', context: {} }),
      ),
    );
    expect(persian).toContain(translateCommand('fa', 'command.placeholder'));
    expect(persian).not.toContain('Ask for a change on this page');
  });
});

describe('AgentActionButton render', () => {
  it('renders the new project agent button in both languages', () => {
    const english = renderToStaticMarkup(
      createElement(
        ActionCenterProvider,
        { api: UNUSED_API },
        createElement(AgentActionButton, {
          spec: NEW_PROJECT_ACTION,
          language: 'en',
        }),
      ),
    );
    expect(english).toContain('data-testid="agent-new-project"');
    expect(english).toContain(translateAction('en', 'actions.newProject.button'));
    const persian = renderToStaticMarkup(
      createElement(
        ActionCenterProvider,
        { api: UNUSED_API },
        createElement(AgentActionButton, {
          spec: NEW_PROJECT_ACTION,
          language: 'fa',
        }),
      ),
    );
    expect(persian).toContain(translateAction('fa', 'actions.newProject.button'));
  });
});

describe('ActionStatusCard render', () => {
  it('shows the plan, progress, result summary, output and undo per version', () => {
    const action = trackedAction({
      state: 'done',
      result: {
        summary: 'Created Demo Series.',
        output: { projectId: 'p-9' },
        versions: [
          {
            versionId: 'version-1',
            targetKind: 'format',
            targetId: 'format-1',
            parentVersionId: null,
            author: 'agent:run-1',
            reason: 'Added the format.',
            undoable: true,
          },
          {
            versionId: 'version-2',
            targetKind: 'format',
            targetId: 'format-1',
            parentVersionId: 'version-1',
            author: 'agent:run-1',
            reason: 'Second version.',
            undoable: false,
          },
        ],
      },
      versions: [
        {
          versionId: 'version-1',
          targetKind: 'format',
          targetId: 'format-1',
          parentVersionId: null,
          author: 'agent:run-1',
          reason: 'Added the format.',
          undoable: true,
        },
        {
          versionId: 'version-2',
          targetKind: 'format',
          targetId: 'format-1',
          parentVersionId: 'version-1',
          author: 'agent:run-1',
          reason: 'Second version.',
          undoable: false,
        },
      ],
      undoneVersionIds: ['version-2'],
    });
    const html = renderToStaticMarkup(
      createElement(
        ActionCenterProvider,
        { api: UNUSED_API },
        createElement(AgentActionButton, { spec: NEW_PROJECT_ACTION, language: 'en' }),
      ),
    );
    expect(html).toContain('New project with the agent');

    const cardHtml = renderToStaticMarkup(
      createElement(ActionStatusCard, { action, language: 'en' }),
    );
    expect(cardHtml).toContain('Create the project.');
    expect(cardHtml).toContain('create-project');
    expect(cardHtml).toContain('Creating project.');
    expect(cardHtml).toContain('1 of 1 steps');
    expect(cardHtml).toContain('Created Demo Series.');
    expect(cardHtml).toContain('p-9');
    expect(cardHtml).toContain('Added the format.');
    expect(cardHtml).toContain('data-testid="version-undo-version-1"');
    expect(cardHtml).not.toContain('data-testid="version-undo-version-2"');
    expect(cardHtml).toContain('Undone');
  });

  it('shows the awaiting-confirmation state with its pending action id and confirm button', () => {
    const cardHtml = renderToStaticMarkup(
      createElement(ActionStatusCard, {
        action: trackedAction({
          id: 'action-import',
          name: 'import-shoots',
          state: 'proposed',
          pendingActionId: 'pending-delete',
        }),
        language: 'en',
        onConfirm: () => Promise.resolve(),
      }),
    );
    expect(cardHtml).toContain('data-state="proposed"');
    expect(cardHtml).toContain('data-pending-action-id="pending-delete"');
    expect(cardHtml).toContain('Waiting for your confirmation.');
    expect(cardHtml).toContain('data-testid="action-pending-id"');
    expect(cardHtml).toContain('pending-delete');
    expect(cardHtml).toContain('data-testid="action-confirm-pending-delete"');
    expect(cardHtml).toContain('Confirm import-shoots');
  });

  it('shows a failed action result with its code and message', () => {
    const cardHtml = renderToStaticMarkup(
      createElement(ActionStatusCard, {
        action: trackedAction({
          state: 'failed',
          result: { code: 'CR-E9356', message: 'The action could not run.' },
        }),
        language: 'en',
      }),
    );
    expect(cardHtml).toContain('CR-E9356');
    expect(cardHtml).toContain('The action could not run.');
  });
});
