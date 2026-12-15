import { describe, expect, it } from 'vitest';

import {
  buildLearningBundle,
  parseLearningOutputText,
  validateLearningOutput,
} from '../src/proposals/index.js';
import { makeCandidate, makeFeedbackEvent, makeProposal } from './proposals-helpers.js';

/**
 * Builds a deterministic bundle with one playbook and one rejected
 * proposal for validation tests.
 *
 * @returns The bundle with one open event.
 */
function sampleBundle() {
  const event = makeFeedbackEvent('fb-1');
  const rejected = makeProposal('rejected-1', {
    state: 'rejected',
    title: 'Highlight numbers in blue',
    change: { station: 'captions', rule: 'Highlight numbers in blue' },
    decidedNote: 'No blue.',
  });
  return buildLearningBundle({
    formatId: 'format-1',
    preset: { captions: { style: 'band' } },
    playbook: '# Playbook\nUse red for numbers.',
    feedbackEvents: [event],
    proposals: [rejected],
  });
}

describe('learning output validation (P13.05)', () => {
  it('accepts a valid bare or fenced JSON reply and trims proposal titles', () => {
    const bundle = sampleBundle();
    const payload = {
      proposals: [makeCandidate({ title: '  Highlight numbers in red  ' })],
    };
    const bare = parseLearningOutputText(JSON.stringify(payload), bundle);
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.value.proposals[0]?.title).toBe('Highlight numbers in red');
    }
    const fenced = parseLearningOutputText(
      `Here is the result:\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``,
      bundle,
    );
    expect(fenced.ok).toBe(true);
    const braced = parseLearningOutputText(`prefix ${JSON.stringify(payload)} suffix`, bundle);
    expect(braced.ok).toBe(true);
  });

  it('rejects malformed JSON and non-object replies', () => {
    const bundle = sampleBundle();
    expect(parseLearningOutputText('', bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    });
    expect(parseLearningOutputText('not json', bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    });
    expect(validateLearningOutput([], bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning output must be a JSON object.' }],
    });
  });

  it('rejects every proposal contract violation with its path', () => {
    const bundle = sampleBundle();
    const base = { proposals: [makeCandidate()] };
    const pathsOf = (value: unknown): string[] => {
      const result = validateLearningOutput(value, bundle);
      return result.ok ? [] : result.issues.map((issue) => issue.path);
    };
    const mutate = (change: (proposal: Record<string, unknown>) => void): string[] => {
      const output = structuredClone(base) as unknown as {
        proposals: Record<string, unknown>[];
      };
      const first = output.proposals[0];
      if (first === undefined) {
        throw new Error('Expected one seeded proposal.');
      }
      change(first);
      return pathsOf(output);
    };

    expect(pathsOf({ ...base, extra: true })).toContain('extra');
    expect(pathsOf({})).toContain('proposals');
    expect(pathsOf({ proposals: 'nope' })).toContain('proposals');
    expect(pathsOf({ proposals: [null] })).toContain('proposals[0]');
    expect(
      mutate((proposal) => {
        proposal.kind = 'unknown';
      }),
    ).toContain('proposals[0].kind');
    expect(
      mutate((proposal) => {
        proposal.title = '   ';
      }),
    ).toContain('proposals[0].title');
    expect(
      mutate((proposal) => {
        proposal.title = 'x'.repeat(301);
      }),
    ).toContain('proposals[0].title');
    expect(
      mutate((proposal) => {
        proposal.change = [];
      }),
    ).toContain('proposals[0].change');
    expect(
      mutate((proposal) => {
        proposal.change = {};
      }),
    ).toContain('proposals[0].change');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = [];
      }),
    ).toContain('proposals[0].evidenceEventIds');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = ['fb-1', 'fb-1'];
      }),
    ).toContain('proposals[0].evidenceEventIds[1]');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = ['fb-unknown'];
      }),
    ).toContain('proposals[0].evidenceEventIds[0]');
    expect(
      mutate((proposal) => {
        Reflect.set(proposal, 'unexpected', true);
      }),
    ).toContain('proposals[0].unexpected');
  });
});
