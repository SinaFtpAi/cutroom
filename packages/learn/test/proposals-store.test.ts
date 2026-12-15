import { describe, expect, it } from 'vitest';

import { InMemoryProposalStore, LearningError } from '../src/proposals/index.js';
import { makeProposal } from './proposals-helpers.js';

describe('in-memory proposal store (P13.05)', () => {
  it('clones rows in and out, filters by format and rejects duplicate ids', async () => {
    const store = new InMemoryProposalStore();
    const first = makeProposal('proposal-1');
    const second = makeProposal('proposal-2', { formatId: 'format-2' });
    await store.insert(first);
    await store.insert(second);
    first.change = { mutated: true };
    expect((await store.findById('proposal-1'))?.change).toEqual({ rule: 'Rule from proposal-1' });
    expect((await store.list()).map((proposal) => proposal.id)).toEqual([
      'proposal-1',
      'proposal-2',
    ]);
    expect((await store.listByFormat('format-1')).map((proposal) => proposal.id)).toEqual([
      'proposal-1',
    ]);
    expect(await store.findById('missing')).toBeUndefined();
    const duplicate = await store
      .insert(makeProposal('proposal-1'))
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(LearningError);
  });
});
