import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import {
  CutwrightError,
  FileLocks,
  NodeKindRegistry,
  buildPlan,
  executePlan,
} from '@cutwright/core';
import { resolveExportQaTarget } from '@cutwright/qa';
import type { ExportQaCheck, ExportQaResult, SoundQaOptions, SoundQaResult } from '@cutwright/qa';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ExportQaParamsSchema,
  VoiceChainParamsSchema,
  createExportQaNode,
  exportQaNode,
  exportQaParamFilePaths,
} from '../src/export-qa.js';
import type { ExportQaChecker, ExportQaParams } from '../src/export-qa.js';

/**
 * The `export-qa` node kind (task P6.06): the TypeScript port replacing
 * the interim Python bridge caller. The checker is injected so the
 * node's target mapping, report stamping, finding forwarding and error
 * paths are pinned without spawning media programs; one real synthetic
 * execution and one executor round trip prove the default checker and
 * report publication.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one scratch folder for assets and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-export-qa-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds the final video asset the node consumes.
 *
 * @returns A fixed video asset pointing at a real scratch file.
 */
function videoAsset(): Asset {
  const dir = scratchDir();
  const path = join(dir, 'final.mp4');
  writeFileSync(path, 'fake video');
  return {
    key: 'video-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 10,
    producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
  };
}

/**
 * Builds a node context with silent logs and fresh folders.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus every finding the node added.
 */
function makeContext(
  params: ExportQaParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<ExportQaParams>; findings: Finding[]; outDir: string; tmpDir: string } {
  const dir = scratchDir();
  const tmpDir = join(dir, 'tmp');
  const outDir = join(dir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  return {
    findings,
    outDir,
    tmpDir,
    ctx: {
      params,
      inputs,
      tmpDir,
      outDir,
      rate: { num: 30, den: 1 },
      log: { debug: silent, info: silent, warn: silent, error: silent },
      signal: new AbortController().signal,
      findings: {
        add: (finding: Finding): void => {
          findings.push(finding);
        },
      },
      locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
    },
  };
}

/** Base params matching the 320x240 synthetic delivery profile. */
function baseParams(): ExportQaParams {
  return ExportQaParamsSchema.parse({
    width: 320,
    height: 240,
    fps: 30,
    loudness: -14,
    loudnessTolerance: 1,
    truePeakMaxDb: -1,
  });
}

/**
 * Builds a canned QA result for the node mapping tests.
 *
 * @param ok - Whether the report passes.
 * @param findings - Findings the checker reports.
 * @returns The QA result.
 */
function cannedResult(ok: boolean, findings: Finding[] = []): ExportQaResult {
  const target = resolveExportQaTarget({ width: 320, height: 240, fps: 30, loudness: -14 });
  const checks: ExportQaCheck[] = [
    { name: 'container', ok: true, detail: 'mov,mp4, duration 2.000s', hard: true },
    { name: 'resolution', ok, detail: ok ? 'displayed 320x240' : 'displayed 640x480', hard: true },
  ];
  return {
    report: {
      file: '/tmp/final.mp4',
      ok,
      target,
      checks,
      errors: ok ? [] : ['resolution'],
      warnings: [],
    },
    findings,
  };
}

/**
 * Builds one canned sound QA result carrying the declared and applied
 * voice chain, so node report stamping and finding forwarding are
 * pinned without decoding audio.
 *
 * @param declared - Preset-declared voice chain stages.
 * @param applied - Applied voice chain stages.
 * @param failure - Optional failed sound QA finding.
 * @returns The canned sound QA result.
 */
function cannedSoundResult(
  declared: string[],
  applied: string[],
  failure?: Finding,
): SoundQaResult {
  const failedName = failure?.code === 'CR-E7010' ? 'voice_gap_tail' : undefined;
  return {
    report: {
      ok: failure === undefined,
      voiceChain: {
        declared,
        applied,
        rawMic: false,
        ok: declared.join('|') === applied.join('|'),
      },
      metrics: {
        gapTailEnergyDb: failedName === 'voice_gap_tail' ? -20 : -120,
        rawGapTailEnergyDb: -120,
        gapTailExcessDb: failedName === 'voice_gap_tail' ? 100 : 0,
        leftRightCorrelation: 1,
        spectralDeltaDb: 0,
        speechGapSeconds: 0.4,
        comparedSpectralFrames: 10,
      },
      checks: [
        { name: 'voice_chain_swap', ok: true, detail: 'chains match', hard: true },
        { name: 'voice_enhancer_forbidden', ok: true, detail: 'no enhancer', hard: true },
        {
          name: 'voice_gap_tail',
          ok: failedName !== 'voice_gap_tail',
          detail: failedName === 'voice_gap_tail' ? 'gap tail -20 dB' : 'gap tail -120 dB',
          hard: true,
        },
        { name: 'voice_stereo_correlation', ok: true, detail: 'correlation 1', hard: true },
        { name: 'voice_spectral_delta', ok: true, detail: 'delta 0 dB', hard: true },
      ],
      errors: failedName === undefined ? [] : [failedName],
    },
    findings: failure === undefined ? [] : [failure],
  };
}

/**
 * Builds a synthetic 16 kHz stereo speech WAV fixture with one 0.4 s
 * gap, optionally with an artificial reverb tail.
 *
 * @param path - File path to write.
 * @param withReverb - Whether to add the delayed reverb tap.
 * @returns The written path.
 */
function writeSpeechWav(path: string, withReverb: boolean): string {
  const sampleRate = 16_000;
  const totalSamples = Math.round(sampleRate * 1.2);
  const delaySamples = Math.round(sampleRate * 0.25);
  const dry = new Float32Array(totalSamples);
  for (let index = 0; index < totalSamples; index += 1) {
    const seconds = index / sampleRate;
    const inSpeech = (seconds >= 0 && seconds < 0.4) || (seconds >= 0.8 && seconds < 1.2);
    if (inSpeech) {
      dry[index] = 0.25 * Math.sin(2 * Math.PI * 220 * seconds);
    }
  }
  const samples = new Float32Array(totalSamples);
  for (let index = 0; index < totalSamples; index += 1) {
    const delayed = index >= delaySamples ? (dry[index - delaySamples] ?? 0) : 0;
    samples[index] = (dry[index] ?? 0) + (withReverb ? 0.4 * delayed : 0);
  }
  const dataBytes = totalSamples * 2 * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < totalSamples; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    const pcm = Math.round(value * 32_767);
    buffer.writeInt16LE(pcm, 44 + index * 4);
    buffer.writeInt16LE(pcm, 46 + index * 4);
  }
  writeFileSync(path, buffer);
  return path;
}

describe('export-qa node (P6.06)', () => {
  it('declares one 4K decoder and marks the kind heavy and deterministic', () => {
    const node = createExportQaNode();
    expect(node.resources.decoders4k).toBe(1);
    expect(node.resources.heavy).toBe(true);
    expect(node.deterministic).toBe(true);
    expect(exportQaNode.outputs).toEqual({ report: 'report' });
  });

  it('maps node params to the QA target and stamps the written report asset', async () => {
    const calls: {
      filePath: string;
      target: Parameters<ExportQaChecker>[1];
      options: Parameters<ExportQaChecker>[2];
    }[] = [];
    const checker: ExportQaChecker = (filePath, target, options) => {
      calls.push({ filePath, target, options });
      return Promise.resolve(cannedResult(true));
    };
    const video = videoAsset();
    const { ctx, findings } = makeContext(baseParams(), { video });
    const result = await createExportQaNode(checker).execute(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.filePath).toBe(video.path);
    expect(calls[0]?.target).toEqual({
      width: 320,
      height: 240,
      fps: 30,
      pixelFormat: 'yuv420p',
      videoCodec: 'h264',
      audioCodec: 'aac',
      sampleRate: 48_000,
      channels: 2,
      loudness: -14,
      loudnessTolerance: 1,
      truePeakMax: -1,
    });
    expect(calls[0]?.options).toMatchObject({ memoryMb: 512 });
    expect(calls[0]?.options.signal).toBeInstanceOf(AbortSignal);
    expect(findings).toEqual([]);
    expect(result.report.type).toBe('report');
    expect(result.report.path).toBe(join(ctx.tmpDir, 'export-qa-report.json'));
    expect(existsSync(result.report.path)).toBe(true);
    expect(result.report.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.report.producedBy).toEqual({
      node: 'export-qa',
      kind: 'export-qa',
      kindVersion: '3',
      inputs: ['video-key'],
    });
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({ ok: true });
  });

  it('returns the report and forwards every finding when QA fails', async () => {
    const failure: Finding = {
      code: 'CR-E7002',
      severity: 'error',
      message: "Export QA check 'resolution' failed: displayed 640x480.",
      hint: 'Re-encode the final at the delivery size, frame rate and colour tags.',
      data: { check: 'resolution' },
    };
    const checker: ExportQaChecker = () => Promise.resolve(cannedResult(false, [failure]));
    const { ctx, findings } = makeContext(baseParams(), { video: videoAsset() });
    const result = await createExportQaNode(checker).execute(ctx);
    expect(findings).toEqual([failure]);
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({
      ok: false,
      errors: ['resolution'],
    });
  });

  it('refuses a run without its video input with CR-E7000', async () => {
    const { ctx } = makeContext(baseParams(), {});
    await expect(
      createExportQaNode(() => {
        throw new Error('checker must not be called');
      }).execute(ctx),
    ).rejects.toMatchObject({ finding: { code: 'CR-E7000' } });
  });

  it('turns a report write failure into CR-E8004', async () => {
    const checker: ExportQaChecker = () => Promise.resolve(cannedResult(true));
    const { ctx } = makeContext(baseParams(), { video: videoAsset() });
    rmSync(ctx.tmpDir, { recursive: true, force: true });
    writeFileSync(ctx.tmpDir, 'not a folder');
    const failure = await createExportQaNode(checker)
      .execute(ctx)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CutwrightError);
    expect((failure as CutwrightError).finding.code).toBe('CR-E8004');
  });

  it('publishes a failed QA report through the executor and fails the run findings', async () => {
    const failure: Finding = {
      code: 'CR-E7002',
      severity: 'error',
      message: "Export QA check 'resolution' failed: displayed 640x480.",
      hint: 'Re-encode the final at the delivery size, frame rate and colour tags.',
      data: { check: 'resolution' },
    };
    const video = videoAsset();
    const registry = new NodeKindRegistry([
      createExportQaNode(() => Promise.resolve(cannedResult(false, [failure]))),
    ]);
    const plan = buildPlan(
      [
        {
          id: 'export-qa',
          kind: 'export-qa',
          params: baseParams(),
          inputs: { video: 'video-key' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'video-key', type: 'video', sha256: 'b'.repeat(64) }],
      },
    );
    const silent = (): void => undefined;
    const dir = scratchDir();
    const outcome = await executePlan(plan, {
      registry,
      editDir: join(dir, 'edit'),
      workDir: join(dir, 'work'),
      inputAssets: { 'video-key': video },
      jobs: 1,
      memoryBudgetMb: 4096,
      rate: { num: 30, den: 1 },
      log: { debug: silent, info: silent, warn: silent, error: silent },
      locks: new FileLocks({
        heavyLockPath: join(dir, 'heavy.lock'),
        gpuLockPath: join(dir, 'gpu.lock'),
      }),
    });
    expect(outcome.findings.some((item) => item.code === 'CR-E7002')).toBe(true);
    const report = outcome.assets['export-qa:report'];
    expect(report).toBeDefined();
    expect(existsSync(report?.path ?? '')).toBe(true);
    expect(JSON.parse(readFileSync(report?.path ?? '', 'utf8'))).toMatchObject({ ok: false });
  });

  it('runs the default TypeScript checker on a synthetic final', async () => {
    const dir = scratchDir();
    const path = join(dir, 'final.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=30:duration=1.5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1.5',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-af',
        'loudnorm=I=-14:TP=-1.5:LRA=11',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-ar',
        '48000',
        path,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(generated.status, `fixture final failed: ${generated.stderr}`).toBe(0);
    const video: Asset = {
      key: 'video-key',
      type: 'video',
      path,
      sha256: 'b'.repeat(64),
      bytes: 10,
      producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
    };
    const params = ExportQaParamsSchema.parse({
      width: 320,
      height: 240,
      fps: 30,
      loudness: -14,
      loudnessTolerance: 1,
      truePeakMaxDb: -1,
    });
    const { ctx, findings } = makeContext(params, { video });
    const result = await createExportQaNode().execute(ctx);
    expect(findings).toEqual([]);
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({ ok: true });
  }, 120_000);

  it('records the preset-declared voice chain and forwards sound QA findings (P6.12)', async () => {
    const failure: Finding = {
      code: 'CR-E7010',
      severity: 'error',
      message: 'Sound QA check voice_gap_tail failed: gap tail -20 dB.',
      hint: 'Remove reverb or room effect from the voice chain, then run again.',
      data: { check: 'voice_gap_tail' },
    };
    let received: SoundQaOptions | undefined;
    const checker: ExportQaChecker = () => Promise.resolve(cannedResult(true));
    const soundChecker = (options: SoundQaOptions): Promise<SoundQaResult> => {
      received = options;
      return Promise.resolve(cannedSoundResult(['voice-clean:deepfilternet'], ['raw'], failure));
    };
    const video = videoAsset();
    const params = ExportQaParamsSchema.parse({
      ...baseParams(),
      voiceChain: {
        declared: ['voice-clean:deepfilternet'],
        applied: ['raw'],
        rawMic: false,
      },
      rawVoicePath: '/tmp/raw-voice.wav',
    });
    const { ctx, findings } = makeContext(params, { video });
    const result = await createExportQaNode(checker, soundChecker).execute(ctx);
    expect(received).toMatchObject({
      processedPath: video.path,
      rawPath: '/tmp/raw-voice.wav',
      declaredVoiceChain: ['voice-clean:deepfilternet'],
      appliedVoiceChain: ['raw'],
      rawMic: false,
    });
    expect(findings).toEqual([failure]);
    expect(JSON.parse(readFileSync(result.report.path, 'utf8'))).toMatchObject({
      ok: false,
      errors: ['voice_gap_tail'],
      voiceChain: {
        declared: ['voice-clean:deepfilternet'],
        applied: ['raw'],
        rawMic: false,
        ok: false,
      },
      soundQa: {
        ok: false,
        metrics: { gapTailEnergyDb: -20, gapTailExcessDb: 100 },
      },
    });
  });

  it('rejects a voice chain that omits applied (P6.12)', () => {
    expect(VoiceChainParamsSchema.safeParse({ declared: ['raw'], rawMic: true }).success).toBe(
      false,
    );
    expect(
      ExportQaParamsSchema.safeParse({
        voiceChain: { declared: ['raw'], rawMic: true },
      }).success,
    ).toBe(false);
    expect(
      VoiceChainParamsSchema.safeParse({
        declared: ['raw'],
        applied: ['raw'],
        rawMic: true,
      }).success,
    ).toBe(true);
  });

  it('rejects rawVoicePath without voiceChain and does not invent a chain record (P6.12)', async () => {
    const rawPathOnly = { ...baseParams(), rawVoicePath: '/tmp/raw-voice.wav' };
    expect(ExportQaParamsSchema.safeParse(rawPathOnly).success).toBe(false);

    let soundCalls = 0;
    const checker: ExportQaChecker = () => Promise.resolve(cannedResult(true));
    const soundChecker = (): Promise<SoundQaResult> => {
      soundCalls += 1;
      return Promise.resolve(cannedSoundResult(['raw'], ['raw']));
    };
    const { ctx } = makeContext(rawPathOnly, { video: videoAsset() });
    const result = await createExportQaNode(checker, soundChecker).execute(ctx);
    expect(soundCalls).toBe(0);
    const report: unknown = JSON.parse(readFileSync(result.report.path, 'utf8'));
    expect(report).not.toHaveProperty('voiceChain');
    expect(report).not.toHaveProperty('soundQa');
  });

  it('returns rawVoicePath for the cache key and ignores absent or empty values (P6.12)', () => {
    expect(exportQaParamFilePaths({ rawVoicePath: '/tmp/raw.wav' })).toEqual(['/tmp/raw.wav']);
    expect(exportQaParamFilePaths({})).toEqual([]);
    expect(exportQaParamFilePaths({ rawVoicePath: '' })).toEqual([]);
    expect(exportQaParamFilePaths(null)).toEqual([]);
  });

  it('fails a reverb-tail synthetic fixture with CR-E7010 and passes clean raw mic (P6.12)', async () => {
    const dir = scratchDir();
    const rawPath = writeSpeechWav(join(dir, 'raw.wav'), false);
    const wetPath = writeSpeechWav(join(dir, 'wet.wav'), true);
    const checker: ExportQaChecker = () => Promise.resolve(cannedResult(true));
    const assetAt = (path: string): Asset => ({
      key: 'video-key',
      type: 'video',
      path,
      sha256: 'b'.repeat(64),
      bytes: 10,
      producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '2', inputs: [] },
    });
    const paramsFor = (): ExportQaParams =>
      ExportQaParamsSchema.parse({
        ...baseParams(),
        voiceChain: { declared: ['raw'], applied: ['raw'], rawMic: true },
        rawVoicePath: rawPath,
      });

    const cleanContext = makeContext(paramsFor(), { video: assetAt(rawPath) });
    const cleanResult = await createExportQaNode(checker).execute(cleanContext.ctx);
    expect(cleanContext.findings).toEqual([]);
    expect(JSON.parse(readFileSync(cleanResult.report.path, 'utf8'))).toMatchObject({
      ok: true,
      voiceChain: { declared: ['raw'], applied: ['raw'], rawMic: true, ok: true },
      soundQa: { ok: true },
    });

    const wetContext = makeContext(paramsFor(), { video: assetAt(wetPath) });
    const wetResult = await createExportQaNode(checker).execute(wetContext.ctx);
    expect(wetContext.findings.map((item) => item.code)).toContain('CR-E7010');
    expect(JSON.parse(readFileSync(wetResult.report.path, 'utf8'))).toMatchObject({
      ok: false,
      errors: ['voice_gap_tail'],
      voiceChain: { declared: ['raw'], applied: ['raw'], rawMic: true, ok: true },
    });
  }, 60_000);
});
