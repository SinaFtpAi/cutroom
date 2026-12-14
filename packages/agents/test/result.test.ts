import { describe, expect, it } from 'vitest';

import { sandboxPathProblem, validateAgentResult } from '../src/result.js';
import type { AgentResult } from '../src/index.js';

/**
 * A valid changed result the validation tests mutate one field at a time.
 *
 * @param overrides - Fields to replace on the valid result.
 * @returns The result under test.
 */
function agentResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    outcome: 'changed',
    changedFiles: ['edit.yaml'],
    summary: 'Fixed the caption.',
    reportEvents: [],
    ...overrides,
  };
}

describe('agent result validation (P12.01)', () => {
  it('accepts a consistent changed result', () => {
    expect(validateAgentResult(agentResult())).toEqual([]);
    expect(validateAgentResult(agentResult({ outcome: 'no-change', changedFiles: [] }))).toEqual(
      [],
    );
  });

  it('names a changed file that escapes the sandbox', () => {
    const problems = validateAgentResult(agentResult({ changedFiles: ['../outside.yaml'] }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('../outside.yaml');
  });

  it('names an outcome that disagrees with its changed files', () => {
    expect(validateAgentResult(agentResult({ changedFiles: [] }))[0]).toContain('changedFiles');
    expect(
      validateAgentResult(agentResult({ outcome: 'no-change', changedFiles: ['edit.yaml'] }))[0],
    ).toContain('changedFiles');
    expect(
      validateAgentResult(agentResult({ outcome: 'failed', changedFiles: ['edit.yaml'] }))[0],
    ).toContain('failed');
    expect(validateAgentResult(agentResult({ outcome: 'failed', changedFiles: [] }))).toEqual([]);
  });

  it('names duplicate changed files and negative token counts', () => {
    const problems = validateAgentResult(
      agentResult({ changedFiles: ['edit.yaml', 'edit.yaml'], tokensIn: -1, tokensOut: 1.5 }),
    );
    expect(problems.join('\n')).toContain('duplicate');
    expect(problems.join('\n')).toContain('tokensIn');
    expect(problems.join('\n')).toContain('tokensOut');
  });

  it('names an empty summary and a malformed report event', () => {
    const problems = validateAgentResult(
      agentResult({ summary: '  ', reportEvents: [{ kind: '', text: '' }] }),
    );
    expect(problems.join('\n')).toContain('summary');
    expect(problems.join('\n')).toContain('reportEvents');
  });

  it('classifies sandbox paths', () => {
    expect(sandboxPathProblem('edit.yaml')).toBeUndefined();
    expect(sandboxPathProblem('edit/segments.yaml')).toBeUndefined();
    expect(sandboxPathProblem('')).toBeDefined();
    expect(sandboxPathProblem('/tmp/edit.yaml')).toBeDefined();
    expect(sandboxPathProblem('../outside.yaml')).toBeDefined();
    expect(sandboxPathProblem('edit/../outside.yaml')).toBeDefined();
    expect(sandboxPathProblem('edit//segments.yaml')).toBeDefined();
    expect(sandboxPathProblem('edit\\segments.yaml')).toBeDefined();
  });
});
