import { compileStoryShape } from './story.js';
import type { CompileShapeEntry } from './story.js';

/**
 * The declared reel graph (architecture section 5), as data.
 *
 * A reel inserts the takes gate (`match-takes`, then the human-gate
 * `picks`) after alignment and before the cut plan, and the matte chain
 * (`matte`, then `head-track`) after the base and before the camera.
 * Everything else is the story chain, so the reel list is derived from
 * the story list with those insertions spliced in, keeping the two
 * declared shapes in one place the compiler can filter by preset.
 *
 * The story finish (`audio-chain`, `encode-final`, task P3.08) does
 * not leak into reels (task P3.08 review, finding 8): a reel keeps
 * its `mix`, `loudness` and `encode` tail until the reel encode work
 * (P6) splits the finishes deliberately.
 */
export const compileReelShape: readonly CompileShapeEntry[] = compileStoryShape.flatMap(
  (entry): CompileShapeEntry[] => {
    if (entry.kind === 'align') {
      return [entry, { id: 'match-takes', kind: 'match-takes' }, { id: 'picks', kind: 'picks' }];
    }
    if (entry.kind === 'base') {
      return [entry, { id: 'matte', kind: 'matte' }, { id: 'head-track', kind: 'head-track' }];
    }
    if (entry.kind === 'audio-chain') {
      return [
        { id: 'mix', kind: 'mix' },
        { id: 'loudness', kind: 'loudness' },
      ];
    }
    if (entry.kind === 'encode-final') {
      return [{ id: 'encode', kind: 'encode' }];
    }
    return [entry];
  },
);
