import type { Finding, Rate } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import type { BlockManifest, Cue } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  CUE_ANCHOR_CODE,
  CUE_DURATION_CODE,
  CUE_LAYER_CODE,
  CUE_UNKNOWN_BLOCK_CODE,
  CUE_VARIABLE_CODE,
  resolveCueAnchor,
  resolveCues,
  validateCueVariables,
} from '../src/cues.js';
import type { CueResolutionContext } from '../src/cues.js';

/**
 * Cue anchor resolution, duration rules, and manifest variable
 * validation (task P5.03): anchors land on exact frames, durations
 * follow the block manifest, and every seeded fault reports its own
 * finding code with the cue key path a cue writer needs to fix it.
 */

/** Timeline rate of the fixtures: 30 frames per second. */
const TEST_RATE: Rate = { num: 30, den: 1 };

/**
 * Frame-space timeline the fixtures resolve against: two segments, the
 * anchored word spoken twice in the second one, and two markers.
 *
 * @returns The resolution context.
 */
function testContext(): CueResolutionContext {
  return {
    rate: TEST_RATE,
    segments: [
      { id: 'L03', startFrame: toFrame(90), endFrame: toFrame(180) },
      { id: 'L04', startFrame: toFrame(180), endFrame: toFrame(300) },
    ],
    words: [
      { segmentId: 'L04', text: 'نسخه', startFrame: toFrame(190), endFrame: toFrame(205) },
      { segmentId: 'L04', text: '۱۴۰۰', startFrame: toFrame(210), endFrame: toFrame(225) },
      { segmentId: 'L04', text: '۱۴۰۰', startFrame: toFrame(245), endFrame: toFrame(260) },
      { segmentId: 'L04', text: 'پایان', startFrame: toFrame(292), endFrame: toFrame(298) },
    ],
    markers: [
      { name: 'intro', frame: toFrame(150) },
      { name: 'punch', frame: toFrame(270) },
    ],
  };
}

/**
 * The counter manifest most fixtures resolve against: `to` is the one
 * required variable, the rest carry defaults of every declared type.
 *
 * @param overrides - Manifest fields to replace for one fixture.
 * @returns The manifest.
 */
function counterManifest(overrides: Partial<BlockManifest> = {}): BlockManifest {
  return {
    version: 1,
    name: 'series/counter',
    description: 'Counts from one number to another on a spoken word.',
    layer: ['back', 'front'],
    duration: { min_s: 0.6, default: 'until_segment_end' },
    variables: [
      { id: 'from', type: 'number', default: 0 },
      { id: 'to', type: 'number' },
      { id: 'tone', type: 'enum', values: ['bad', 'safe', 'blue', 'brand'], default: 'blue' },
      { id: 'label', type: 'string', default: 'count' },
      { id: 'active', type: 'boolean', default: true },
      { id: 'tint', type: 'color', default: '#ff0000' },
    ],
    safe_zone: true,
    composition: 'index.html',
    ...overrides,
  };
}

/**
 * A fixed-duration paper-sheet manifest on the full layer.
 *
 * @param overrides - Manifest fields to replace for one fixture.
 * @returns The manifest.
 */
function paperManifest(overrides: Partial<BlockManifest> = {}): BlockManifest {
  return {
    version: 1,
    name: 'series/paper-sheet',
    description: 'Shows a paper sheet for a fixed time.',
    layer: ['full'],
    duration: { min_s: 0.4, default: 2 },
    variables: [],
    safe_zone: true,
    composition: 'index.html',
    ...overrides,
  };
}

/**
 * Runs one call expected to throw a coded finding and returns it.
 *
 * @param run - The call to run.
 * @returns The finding the call threw.
 */
function thrownFinding(run: () => unknown): Finding {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

describe('resolveCueAnchor (P5.03)', () => {
  it('lands a word anchor on the first matching word frame', () => {
    const anchor = resolveCueAnchor({ word: '۱۴۰۰', segment: 'L04' }, testContext());
    expect(anchor.kind).toBe('word');
    expect(anchor.frame).toBe(210);
    expect(anchor.segmentId).toBe('L04');
    expect(anchor.word).toBe('۱۴۰۰');
    expect(anchor.occurrence).toBe(0);
  });

  it('lands a word anchor on the requested occurrence', () => {
    const anchor = resolveCueAnchor({ word: '۱۴۰۰', segment: 'L04', occurrence: 1 }, testContext());
    expect(anchor.frame).toBe(245);
    expect(anchor.occurrence).toBe(1);
  });

  it('reports a word occurrence the segment does not hold', () => {
    const thrown = thrownFinding(() =>
      resolveCueAnchor({ word: '۱۴۰۰', segment: 'L04', occurrence: 2 }, testContext(), 3),
    );
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
    expect(thrown.message).toContain('۱۴۰۰');
    expect(thrown.location?.keyPath).toBe('cues[3].at.word');
  });

  it('reports a word spoken in another segment as missing here', () => {
    const thrown = thrownFinding(() =>
      resolveCueAnchor({ word: '۱۴۰۰', segment: 'L03' }, testContext()),
    );
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
    expect(thrown.message).toContain('L03');
  });

  it('lands a segment anchor on the segment start by default', () => {
    const anchor = resolveCueAnchor({ segment: 'L04' }, testContext());
    expect(anchor.kind).toBe('segment');
    expect(anchor.frame).toBe(180);
  });

  it('lands a segmentEnd anchor on the segment end frame', () => {
    const anchor = resolveCueAnchor({ segment: 'L04', segmentEnd: true }, testContext());
    expect(anchor.frame).toBe(300);
  });

  it('reports an anchor naming an unknown segment', () => {
    const thrown = thrownFinding(() => resolveCueAnchor({ segment: 'L09' }, testContext(), 1));
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
    expect(thrown.location?.keyPath).toBe('cues[1].at.segment');
    expect(thrown.message).toContain('L09');
    expect(thrown.hint).toContain('L03');
  });

  it('lands an absolute frame anchor as written', () => {
    const anchor = resolveCueAnchor({ frame: 45 }, testContext());
    expect(anchor.kind).toBe('frame');
    expect(anchor.frame).toBe(45);
  });

  it('reports a frame anchor that is not a whole frame', () => {
    const thrown = thrownFinding(() => resolveCueAnchor({ frame: 45.5 }, testContext()));
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
  });

  it('converts a seconds anchor to the nearest frame at the timeline rate', () => {
    const anchor = resolveCueAnchor({ seconds: 0.5 }, testContext());
    expect(anchor.kind).toBe('frame');
    expect(anchor.frame).toBe(15);
  });

  it('lands a marker anchor on the named marker frame', () => {
    const anchor = resolveCueAnchor({ marker: 'punch' }, testContext());
    expect(anchor.kind).toBe('marker');
    expect(anchor.frame).toBe(270);
  });

  it('reports an unknown marker and names the known ones', () => {
    const thrown = thrownFinding(() => resolveCueAnchor({ marker: 'outro' }, testContext(), 2));
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
    expect(thrown.location?.keyPath).toBe('cues[2].at.marker');
    expect(thrown.hint).toContain('intro');
    expect(thrown.hint).toContain('punch');
  });

  it('reports an anchor with no anchor kind at all', () => {
    const thrown = thrownFinding(() => resolveCueAnchor({}, testContext()));
    expect(thrown.code).toBe(CUE_ANCHOR_CODE);
  });
});

describe('validateCueVariables (P5.03)', () => {
  it('accepts vars that satisfy the manifest', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'back',
      vars: { from: 70, to: 1400, tone: 'bad', label: 'pages' },
    };
    expect(validateCueVariables(cue, counterManifest(), 0)).toEqual([]);
  });

  it('reports an unknown variable with a did-you-mean suggestion', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: 5, too: 9 },
    };
    const findings = validateCueVariables(cue, counterManifest(), 4);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(CUE_VARIABLE_CODE);
    expect(findings[0]?.message).toContain("'too'");
    expect(findings[0]?.hint).toContain("Did you mean 'to'?");
    expect(findings[0]?.data?.suggestion).toBe('to');
    expect(findings[0]?.location?.keyPath).toBe('cues[4].vars.too');
  });

  it('reports an unknown variable with no near suggestion', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: 5, zzz: 1 },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(CUE_VARIABLE_CODE);
    expect(findings[0]?.data?.suggestion).toBeUndefined();
  });

  it('reports a string where the manifest declares a number', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: '1400' },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings.map((item) => item.code)).toEqual([CUE_VARIABLE_CODE]);
    expect(findings[0]?.message).toContain("'to'");
    expect(findings[0]?.message).toContain('number');
  });

  it('reports a non-finite number variable', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: Number.NaN },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings.map((item) => item.code)).toEqual([CUE_VARIABLE_CODE]);
  });

  it('reports a string where the manifest declares a boolean', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: 5, active: 'yes' },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings.map((item) => item.code)).toEqual([CUE_VARIABLE_CODE]);
    expect(findings[0]?.message).toContain('boolean');
  });

  it('reports an enum value outside the manifest values', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: 5, tone: 'green' },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings.map((item) => item.code)).toEqual([CUE_VARIABLE_CODE]);
    expect(findings[0]?.hint).toContain('bad');
    expect(findings[0]?.hint).toContain('brand');
  });

  it('reports a non-string color variable', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { to: 5, tint: 42 },
    };
    const findings = validateCueVariables(cue, counterManifest(), 0);
    expect(findings.map((item) => item.code)).toEqual([CUE_VARIABLE_CODE]);
    expect(findings[0]?.message).toContain('color');
  });

  it('reports a required variable the cue does not set', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { frame: 10 },
      layer: 'back',
      vars: { from: 1 },
    };
    const findings = validateCueVariables(cue, counterManifest(), 2);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(CUE_VARIABLE_CODE);
    expect(findings[0]?.message).toContain("'to'");
    expect(findings[0]?.location?.keyPath).toBe('cues[2].vars.to');
  });

  it('accepts a cue with no vars at all when every variable has a default', () => {
    const manifest = counterManifest({
      variables: [{ id: 'from', type: 'number', default: 0 }],
      duration: { min_s: 0.5, default: 1 },
    });
    const cue: Cue = { block: 'series/counter', at: { frame: 10 }, layer: 'back' };
    expect(validateCueVariables(cue, manifest, 0)).toEqual([]);
  });
});

describe('resolveCues (P5.03)', () => {
  it('resolves a word cue to the segment end under until_segment_end and merges defaults', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'back',
      vars: { from: 70, to: 1400 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.findings).toEqual([]);
    expect(result.resolved).toHaveLength(1);
    const resolvedCue = result.resolved[0];
    expect(resolvedCue?.startFrame).toBe(210);
    expect(resolvedCue?.endFrame).toBe(300);
    expect(resolvedCue?.durationFrames).toBe(90);
    expect(resolvedCue?.vars).toEqual({
      from: 70,
      to: 1400,
      tone: 'blue',
      label: 'count',
      active: true,
      tint: '#ff0000',
    });
    expect(resolvedCue?.cueIndex).toBe(0);
  });

  it('applies a numeric default duration in frames', () => {
    const cue: Cue = { block: 'series/paper-sheet', at: { segment: 'L03' }, layer: 'full' };
    const manifests = new Map([['series/paper-sheet', paperManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.findings).toEqual([]);
    expect(result.resolved[0]?.startFrame).toBe(90);
    expect(result.resolved[0]?.durationFrames).toBe(60);
    expect(result.resolved[0]?.endFrame).toBe(150);
  });

  it('reports an unknown block and resolves nothing for that cue', () => {
    const cue: Cue = { block: 'series/missing', at: { frame: 10 }, layer: 'back' };
    const result = resolveCues([cue], new Map(), testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([CUE_UNKNOWN_BLOCK_CODE]);
    expect(result.findings[0]?.location?.keyPath).toBe('cues[0].block');
    expect(result.findings[0]?.hint).toContain('blocks list');
  });

  it('reports a bad anchor beside an unknown block instead of stopping at the block', () => {
    const cue: Cue = {
      block: 'series/missing',
      at: { word: 'نبود', segment: 'L09' },
      layer: 'back',
    };
    const result = resolveCues([cue], new Map(), testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([
      CUE_UNKNOWN_BLOCK_CODE,
      CUE_ANCHOR_CODE,
    ]);
    expect(result.findings[1]?.location?.keyPath).toBe('cues[0].at.segment');
  });

  it('reports a layer the manifest does not allow', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'full',
      vars: { to: 1400 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([CUE_LAYER_CODE]);
    expect(result.findings[0]?.location?.keyPath).toBe('cues[0].layer');
  });

  it('collects an anchor failure without stopping later cues', () => {
    const cues: Cue[] = [
      { block: 'series/paper-sheet', at: { word: 'نبود', segment: 'L04' }, layer: 'full' },
      { block: 'series/paper-sheet', at: { segment: 'L03' }, layer: 'full' },
    ];
    const manifests = new Map([['series/paper-sheet', paperManifest()]]);
    const result = resolveCues(cues, manifests, testContext());
    expect(result.findings.map((item) => item.code)).toEqual([CUE_ANCHOR_CODE]);
    expect(result.resolved).toHaveLength(1);
    expect(result.resolved[0]?.cueIndex).toBe(1);
  });

  it('reports a duration below the manifest minimum', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: 'پایان', segment: 'L04' },
      layer: 'back',
      vars: { to: 9 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([CUE_DURATION_CODE]);
    expect(result.findings[0]?.location?.keyPath).toBe('cues[0].at');
  });

  it('reports until_segment_end on an anchor with no segment', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { marker: 'punch' },
      layer: 'back',
      vars: { to: 9 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([CUE_DURATION_CODE]);
  });

  it('reports a zero-length until_segment_end cue at the segment end', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { segment: 'L04', segmentEnd: true },
      layer: 'back',
      vars: { to: 9 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toContain(CUE_DURATION_CODE);
  });

  it('excludes a cue whose variables fail validation', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'back',
      vars: { too: 1400 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    // The unknown variable and the missing required `to` both report.
    expect(result.findings.map((item) => item.code)).toEqual([
      CUE_VARIABLE_CODE,
      CUE_VARIABLE_CODE,
    ]);
  });

  it('collects several findings for one cue at once', () => {
    const cue: Cue = {
      block: 'series/counter',
      at: { word: '۱۴۰۰', segment: 'L04' },
      layer: 'wall',
      vars: { too: 1400 },
    };
    const manifests = new Map([['series/counter', counterManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    const codes = result.findings.map((item) => item.code);
    expect(codes).toContain(CUE_LAYER_CODE);
    expect(codes).toContain(CUE_VARIABLE_CODE);
    expect(result.resolved).toEqual([]);
  });

  it('resolves a seconds anchor through the timeline rate', () => {
    const cue: Cue = { block: 'series/paper-sheet', at: { seconds: 1 }, layer: 'full' };
    const manifests = new Map([['series/paper-sheet', paperManifest()]]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.findings).toEqual([]);
    expect(result.resolved[0]?.startFrame).toBe(30);
    expect(result.resolved[0]?.anchor.kind).toBe('frame');
  });

  it('reports CR-E6106 instead of throwing when the manifest minimum overflows', () => {
    const cues: Cue[] = [
      { block: 'series/paper-sheet', at: { segment: 'L03' }, layer: 'full' },
      {
        block: 'series/counter',
        at: { word: '۱۴۰۰', segment: 'L04' },
        layer: 'back',
        vars: { to: 1400 },
      },
    ];
    const manifests = new Map<string, BlockManifest>([
      ['series/paper-sheet', paperManifest({ duration: { min_s: 1e308, default: 2 } })],
      ['series/counter', counterManifest()],
    ]);
    // The overflow is one cue's finding, not a throw aborting the batch:
    // the neighbouring sane cue still resolves.
    const result = resolveCues(cues, manifests, testContext());
    expect(result.findings.map((item) => item.code)).toEqual([CUE_DURATION_CODE]);
    expect(result.resolved).toHaveLength(1);
    expect(result.resolved[0]?.cueIndex).toBe(1);
  });

  it('reports CR-E6106 instead of throwing when the manifest default overflows', () => {
    const cue: Cue = { block: 'series/paper-sheet', at: { segment: 'L03' }, layer: 'full' };
    const manifests = new Map([
      ['series/paper-sheet', paperManifest({ duration: { min_s: 0.4, default: 1e308 } })],
    ]);
    const result = resolveCues([cue], manifests, testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((item) => item.code)).toEqual([CUE_DURATION_CODE]);
    expect(result.findings[0]?.message).toContain('series/paper-sheet');
  });

  it('returns empty results for an empty cue list', () => {
    const result = resolveCues([], new Map(), testContext());
    expect(result.resolved).toEqual([]);
    expect(result.findings).toEqual([]);
  });
});
