import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PARITY_DIR } from './support.js';

/**
 * Guards the parity suite's Cutwright boundary: still capture must go
 * through Cutwright's snapshot wrapper, never a direct spawn of the pinned
 * HyperFrames CLI, so removing Cutwright's snapshot path fails these rows.
 */
describe('hyperframes parity: Cutwright-owned snapshot path', () => {
  it('routes parity stills through Cutwright instead of spawning the HyperFrames CLI directly', () => {
    const files = readdirSync(PARITY_DIR).filter(
      (name) => name !== 'support.test.ts' && (name === 'support.ts' || name.endsWith('.test.ts')),
    );
    let stillUsers = 0;
    for (const file of files) {
      const text = readFileSync(join(PARITY_DIR, file), 'utf8');
      expect(text, `${file} must not reference the pinned HyperFrames binary`).not.toContain(
        'HYPERFRAMES_BIN',
      );
      if (text.includes('snapshotProjectStills')) {
        stillUsers += 1;
        expect(
          text,
          `${file} must import snapshotProjectStills from Cutwright's render package`,
        ).toContain("from '../../../packages/render/src/index.js'");
      }
    }
    expect(stillUsers).toBeGreaterThan(0);
  });
});
