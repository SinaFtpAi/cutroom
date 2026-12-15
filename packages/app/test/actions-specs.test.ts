import { describe, expect, it } from 'vitest';

import {
  ADD_FORMAT_ACTION,
  FIX_JUDGE_PROBLEMS_ACTION,
  IMPORT_SHOOTS_ACTION,
  MAKE_STORY_VERSIONS_ACTION,
  NEW_PROJECT_ACTION,
  PROPOSE_FORMAT_CHANGE_ACTION,
  buildAgentActionInput,
} from '../src/actions/specs.js';

/**
 * Agent button specs (task P12.09): every agent action of P12.08 has
 * one button label, its short form fields, and a pure input builder
 * that validates the form before the action is dispatched.
 */

describe('agent action specs', () => {
  it('exposes the P12.08 button test ids', () => {
    expect(NEW_PROJECT_ACTION.buttonTestId).toBe('agent-new-project');
    expect(ADD_FORMAT_ACTION.buttonTestId).toBe('agent-add-format');
    expect(PROPOSE_FORMAT_CHANGE_ACTION.buttonTestId).toBe('format-ask-agent');
    expect(MAKE_STORY_VERSIONS_ACTION.buttonTestId).toBe('agent-story-versions');
    expect(FIX_JUDGE_PROBLEMS_ACTION.buttonTestId).toBe('agent-fix-judge');
    expect(IMPORT_SHOOTS_ACTION.buttonTestId).toBe('agent-import-shoots');
  });

  it('builds the new-project input and refuses a blank name', () => {
    expect(
      buildAgentActionInput(NEW_PROJECT_ACTION, { name: '  Demo Series  ', priority: 'high' }, {}),
    ).toEqual({ ok: true, input: { name: 'Demo Series', priority: 'high' } });
    expect(
      buildAgentActionInput(NEW_PROJECT_ACTION, { name: '   ', priority: 'high' }, {}),
    ).toEqual({
      ok: false,
      errorKey: 'actions.error.nameRequired',
    });
    expect(buildAgentActionInput(NEW_PROJECT_ACTION, {}, {})).toEqual({
      ok: false,
      errorKey: 'actions.error.nameRequired',
    });
  });

  it('builds the add-format, propose-format-change and story-version inputs', () => {
    expect(
      buildAgentActionInput(
        ADD_FORMAT_ACTION,
        { creatorId: 'creator-1', kind: 'story', reason: ' New series. ' },
        {},
      ),
    ).toEqual({
      ok: true,
      input: { creatorId: 'creator-1', kind: 'story', reason: 'New series.' },
    });
    expect(buildAgentActionInput(ADD_FORMAT_ACTION, { creatorId: '', kind: 'reel' }, {})).toEqual({
      ok: false,
      errorKey: 'actions.error.creatorRequired',
    });
    expect(
      buildAgentActionInput(ADD_FORMAT_ACTION, { creatorId: 'c1', kind: 'bogus' }, {}),
    ).toEqual({ ok: false, errorKey: 'actions.error.kindRequired' });

    expect(
      buildAgentActionInput(
        PROPOSE_FORMAT_CHANGE_ACTION,
        { formatId: 'format-1', request: '  Tighter cuts. ' },
        {},
      ),
    ).toEqual({
      ok: true,
      input: { formatId: 'format-1', request: 'Tighter cuts.' },
    });
    expect(buildAgentActionInput(PROPOSE_FORMAT_CHANGE_ACTION, { formatId: '' }, {})).toEqual({
      ok: false,
      errorKey: 'actions.error.formatRequired',
    });

    expect(
      buildAgentActionInput(
        MAKE_STORY_VERSIONS_ACTION,
        { count: '3', reason: ' Shorter hooks. ' },
        { editId: 'edit-1' },
      ),
    ).toEqual({
      ok: true,
      input: { editId: 'edit-1', count: 3, reason: 'Shorter hooks.' },
    });
    expect(buildAgentActionInput(MAKE_STORY_VERSIONS_ACTION, { count: '3' }, {})).toEqual({
      ok: false,
      errorKey: 'actions.error.targetRequired',
    });
    for (const count of ['0', '11', '1.5', 'abc', '']) {
      expect(
        buildAgentActionInput(MAKE_STORY_VERSIONS_ACTION, { count }, { editId: 'edit-1' }),
        count,
      ).toEqual({ ok: false, errorKey: 'actions.error.countInvalid' });
    }
  });

  it('builds the fix-judge-problems and import-shoots inputs', () => {
    expect(
      buildAgentActionInput(
        FIX_JUDGE_PROBLEMS_ACTION,
        {},
        { stationId: 'station-captions', problems: ['A caption is cramped.'] },
      ),
    ).toEqual({
      ok: true,
      input: { stationId: 'station-captions', problems: ['A caption is cramped.'] },
    });
    expect(buildAgentActionInput(FIX_JUDGE_PROBLEMS_ACTION, {}, {})).toEqual({
      ok: false,
      errorKey: 'actions.error.targetRequired',
    });

    expect(
      buildAgentActionInput(
        IMPORT_SHOOTS_ACTION,
        { sourceDir: ' /shoots/last-week ' },
        { projectId: 'project-1' },
      ),
    ).toEqual({
      ok: true,
      input: { projectId: 'project-1', sourceDir: '/shoots/last-week' },
    });
    expect(buildAgentActionInput(IMPORT_SHOOTS_ACTION, {}, {})).toEqual({
      ok: true,
      input: {},
    });
  });
});
