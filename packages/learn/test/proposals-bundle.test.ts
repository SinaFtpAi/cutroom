import { describe, expect, it } from 'vitest';

import {
  buildLearningBundle,
  filterProposedChanges,
  proposalsMatch,
  selectOpenFeedbackEvents,
  selectRejectedProposals,
} from '../src/proposals/index.js';
import { makeCandidate, makeFeedbackEvent, makeProposal } from './proposals-helpers.js';

describe('learning bundle (P13.05)', () => {
  it('selects open feedback events and rejected proposals deterministically', () => {
    const cited = makeProposal('cited-1', {
      state: 'approved',
      evidenceEventIds: ['fb-cited'],
    });
    const rejectedA = makeProposal('rejected-a', {
      state: 'rejected',
      createdAt: '2026-12-13T09:00:00.000Z',
      change: { rule: 'Rule A' },
    });
    const rejectedB = makeProposal('rejected-b', {
      state: 'rejected',
      createdAt: '2026-12-12T09:00:00.000Z',
      change: { rule: 'Rule B' },
    });
    const otherRejected = makeProposal('rejected-other', {
      formatId: 'format-2',
      state: 'rejected',
    });
    const events = [
      makeFeedbackEvent('fb-late', { createdAt: '2026-12-14T12:00:00.000Z' }),
      makeFeedbackEvent('fb-cited'),
      makeFeedbackEvent('fb-early', { createdAt: '2026-12-14T08:00:00.000Z' }),
      makeFeedbackEvent('fb-other', { formatId: 'format-2' }),
    ];
    const proposals = [cited, rejectedA, rejectedB, otherRejected];
    expect(
      selectOpenFeedbackEvents('format-1', events, proposals).map((event) => event.id),
    ).toEqual(['fb-early', 'fb-late']);
    expect(selectRejectedProposals('format-1', proposals).map((proposal) => proposal.id)).toEqual([
      'rejected-b',
      'rejected-a',
    ]);

    const bundle = buildLearningBundle({
      formatId: 'format-1',
      preset: { language: { digits: 'persian' } },
      playbook: '# Playbook\nUse red for numbers.',
      feedbackEvents: events,
      proposals,
    });
    expect(bundle.openEventIds).toEqual(['fb-early', 'fb-late']);
    expect(bundle.rejectedProposals.map((proposal) => proposal.id)).toEqual([
      'rejected-b',
      'rejected-a',
    ]);
    expect(bundle.promptText).toContain('playbook');
    expect(bundle.promptText).toContain('fb-early');
    expect(bundle.promptText).toContain('rejected-a');
    expect(bundle.promptText).toContain('persian');

    const reversedBundle = buildLearningBundle({
      formatId: 'format-1',
      preset: { language: { digits: 'persian' } },
      playbook: '# Playbook\nUse red for numbers.',
      feedbackEvents: [...events].reverse(),
      proposals: [...proposals].reverse(),
    });
    expect(reversedBundle.promptText).toBe(bundle.promptText);
  });
});

describe('proposal matching against rejected ideas (P13.05)', () => {
  it('matches by kind and normalized title or by canonical change', () => {
    const rejected = makeProposal('rejected-1', {
      kind: 'playbook',
      title: 'Highlight numbers in blue',
      change: { station: 'captions', rule: 'Use blue' },
    });
    expect(
      proposalsMatch(
        makeCandidate({ title: '  HIGHLIGHT   numbers in blue ', change: { other: true } }),
        rejected,
      ),
    ).toBe(true);
    expect(
      proposalsMatch(
        makeCandidate({
          title: 'Different wording',
          change: { rule: 'Use blue', station: 'captions' },
        }),
        rejected,
      ),
    ).toBe(true);
    expect(proposalsMatch(makeCandidate({ kind: 'preset', title: rejected.title }), rejected)).toBe(
      false,
    );
    expect(proposalsMatch(makeCandidate(), rejected)).toBe(false);
  });

  it('filters rejected and repeated candidates, keeping the first accepted one', () => {
    const rejected = makeProposal('rejected-1', {
      title: 'Highlight numbers in blue',
      change: { station: 'captions', rule: 'Highlight numbers in blue' },
      state: 'rejected',
    });
    const rejectedCandidate = makeCandidate({
      title: rejected.title,
      change: rejected.change,
    });
    const acceptedCandidate = makeCandidate();
    const duplicateCandidate = makeCandidate({ title: acceptedCandidate.title });
    const result = filterProposedChanges(
      [rejectedCandidate, acceptedCandidate, duplicateCandidate],
      [rejected],
    );
    expect(result.accepted).toEqual([acceptedCandidate]);
    expect(result.skipped).toEqual([
      { reason: 'rejected', proposal: rejectedCandidate },
      { reason: 'duplicate', proposal: duplicateCandidate },
    ]);
  });
});
