import { join } from 'node:path';

import { runBridgeNode } from '@cutwright/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { bridgeOperationFailure } from './internal/bridge-helpers.js';
import { runAudioBridgeOperation } from './voice-clean.js';

/**
 * Params of the optional `voice-enhance` node kind, validated at
 * the boundary and mirrored by the voiceenhance tool's pydantic
 * request model (the bridge contract test compares the two).
 */
export const VoiceEnhanceParamsSchema = z.strictObject({
  model: z.string().min(1).default('MossFormer2_SE_48K'),
});

/**
 * Inferred `voice-enhance` node params.
 */
export type VoiceEnhanceParams = z.infer<typeof VoiceEnhanceParamsSchema>;

/**
 * Runner seam for the `voice-enhance` factory.
 */
export type VoiceEnhanceBridgeRunner = BridgeRunner;

/**
 * Memory cap for one enhancement, in megabytes. The measured peak
 * VRAM for a 30 s take was 0.25 GiB (voiceenhance README); the cap
 * covers the torch CUDA runtime plus the model with headroom. It
 * was sized for the bridge runner's `prlimit --as` fallback, which
 * must clear torch's CUDA library mappings (the same reason as
 * `voice-clean`: the CUDA build cannot import at 4 GiB), so it is
 * 8 GiB; under the preferred systemd scope (section 9) that is
 * resident headroom.
 */
const VOICE_ENHANCE_MEMORY_MB = 8192;

/**
 * Bridge timeout for one enhancement, in milliseconds. Inference
 * took about 1.7 s for 30 s once loaded, but the first run also
 * downloads the weights (measured at 4 min 50 s), so the node
 * allows thirty minutes for that cold start.
 */
const VOICE_ENHANCE_TIMEOUT_MS = 30 * 60_000;

/**
 * Builds the optional `voice-enhance` node kind.
 *
 * Enhancement is off in the base presets (architecture section 3):
 * the compiler only wires this node when a preset or edit asks
 * for it, because voiceclean remains the default chain. The GPU
 * lock decision belongs to the executor; this kind declares the
 * need so the executor takes it.
 *
 * @param runner - Bridge runner to execute the `enhance` operation.
 * @returns The voice-enhance node kind.
 */
export function createVoiceEnhanceNode(
  runner: VoiceEnhanceBridgeRunner = runBridgeNode,
): NodeKind<VoiceEnhanceParams, { enhanced: 'audio' }> {
  return {
    kind: 'voice-enhance',
    version: '1',
    params: VoiceEnhanceParamsSchema,
    inputs: { audio: 'audio' },
    outputs: { enhanced: 'audio' },
    resources: { heavy: true, gpu: 'required', memoryMb: VOICE_ENHANCE_MEMORY_MB },
    // GPU inference and a first-run weight download are not
    // reproducible byte for byte, so the executor records the
    // output hash and never reuses it across runs.
    deterministic: false,
    async execute(context: NodeContext<VoiceEnhanceParams>): Promise<{ enhanced: Asset }> {
      const input: Asset | undefined = context.inputs.audio;
      if (input === undefined) {
        throw bridgeOperationFailure(
          'The voice-enhance node needs an audio input asset, but none was wired to its audio port.',
        );
      }
      const enhanced = await runAudioBridgeOperation({
        tool: 'voiceenhance',
        operation: 'enhance',
        outputName: 'enhanced',
        params: { ...context.params },
        input,
        outDir: join(context.tmpDir, 'bridge-out'),
        tmpDir: context.tmpDir,
        signal: context.signal,
        log: context.log,
        findings: context.findings,
        runner,
        memoryMb: VOICE_ENHANCE_MEMORY_MB,
        timeoutMs: VOICE_ENHANCE_TIMEOUT_MS,
        kind: 'voice-enhance',
        kindVersion: '1',
      });
      return { enhanced };
    },
  };
}

/**
 * The built-in optional `voice-enhance` node kind, running the real bridge.
 */
export const voiceEnhanceNode: NodeKind<VoiceEnhanceParams, { enhanced: 'audio' }> =
  createVoiceEnhanceNode();
