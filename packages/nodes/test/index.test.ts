import { describe, expect, it } from 'vitest';

import {
  VoiceChainParamsSchema,
  exportQaParamFilePaths,
  packageName,
} from '../src/index.js';
import type { SoundQaChecker, VoiceChainParams } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/nodes` package.
 */
describe('@cutroom/nodes', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/nodes');
  });

  it('re-exports the export-qa voice chain schema, types and param file lookup (P6.12)', () => {
    const params: VoiceChainParams = VoiceChainParamsSchema.parse({
      declared: ['raw'],
      applied: ['raw'],
      rawMic: true,
    });
    expect(params.applied).toEqual(['raw']);
    expect(exportQaParamFilePaths({ rawVoicePath: '/tmp/raw.wav' })).toEqual(['/tmp/raw.wav']);
    const checker: SoundQaChecker | undefined = undefined;
    expect(checker).toBeUndefined();
  });
});
