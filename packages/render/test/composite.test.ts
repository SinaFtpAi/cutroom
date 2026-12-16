import { describe, expect, it } from 'vitest';

import {
  COMPOSITE_VIDEO_CRF,
  alphaModeAtFrame,
  buildCompositeArgs,
  compositeRatesMatch,
  compositeSegments,
  isStillImagePath,
  personGateExpression,
} from '../src/composite.js';

/**
 * Unit tests for the compositor's pure graph builder (task P6.01):
 * range tiling and alpha mode, the person/full gate expressions, the
 * full layer-stack arguments (float formats, masks, every input
 * re-timed, still-image looping, CRF 12 master), and its guard errors.
 */

describe('composite range helpers', () => {
  it('reads the matte inside a range and treats the person as opaque outside', () => {
    const ranges = [
      { startFrame: 85, endFrame: 145 },
      { startFrame: 285, endFrame: 355 },
    ];
    expect(alphaModeAtFrame(84, ranges)).toBe('opaque');
    expect(alphaModeAtFrame(85, ranges)).toBe('matte');
    expect(alphaModeAtFrame(144, ranges)).toBe('matte');
    expect(alphaModeAtFrame(145, ranges)).toBe('opaque');
    expect(alphaModeAtFrame(355, ranges)).toBe('opaque');
  });

  it('tiles the timeline and clamps, merges and drops empty ranges', () => {
    expect(compositeSegments(100, [])).toEqual([{ startFrame: 0, endFrame: 100, mode: 'opaque' }]);
    expect(
      compositeSegments(400, [
        { startFrame: 285, endFrame: 355 },
        { startFrame: 280, endFrame: 300 },
        { startFrame: 90, endFrame: 999 },
      ]),
    ).toEqual([
      { startFrame: 0, endFrame: 90, mode: 'opaque' },
      { startFrame: 90, endFrame: 400, mode: 'matte' },
    ]);
    expect(compositeSegments(0, [{ startFrame: 0, endFrame: 10 }])).toEqual([]);
  });

  it('builds the person gate with matte and full ranges and the empty constant', () => {
    expect(personGateExpression([])).toBe('255');
    expect(personGateExpression([{ startFrame: 5, endFrame: 10 }])).toContain('between(N\\,5\\,9)');
    const withFull = personGateExpression(
      [{ startFrame: 5, endFrame: 10 }],
      [{ startFrame: 20, endFrame: 22 }],
    );
    expect(withFull).toContain('between(N\\,20\\,21)');
    expect(withFull.length).toBeGreaterThan(
      personGateExpression([{ startFrame: 5, endFrame: 10 }]).length,
    );
  });

  it('compares rates as speeds and recognises still-image paths', () => {
    expect(compositeRatesMatch({ num: 30000, den: 1001 }, { num: 60000, den: 2002 })).toBe(true);
    expect(compositeRatesMatch({ num: 30, den: 1 }, { num: 25, den: 1 })).toBe(false);
    expect(isStillImagePath('/layers/back.PNG')).toBe(true);
    expect(isStillImagePath('/layers/back.mov')).toBe(false);
  });
});

describe('buildCompositeArgs', () => {
  it('builds the full float layer stack with every input re-timed and a CRF 12 master', () => {
    const args = buildCompositeArgs({
      basePath: '/media/base.mp4',
      mattePath: '/media/alpha.mp4',
      occluderPath: '/media/occ.mp4',
      wallPath: '/media/wall.mov',
      backPath: '/media/back.png',
      fullPath: '/media/full.png',
      frontPath: '/media/front.mov',
      outputPath: '/media/out.mp4',
      matteRanges: [{ startFrame: 5, endFrame: 10 }],
      fullRanges: [{ startFrame: 20, endFrame: 22 }],
      frameCount: 30,
      frameRate: { num: 30, den: 1 },
      inputWidth: 1920,
      inputHeight: 1080,
    });
    const filter = args.join(' ');
    expect(filter).toContain('gbrpf32le');
    expect(filter).toContain('grayf32le');
    expect(filter).toContain("blend=all_expr='A*(1-B)'");
    // Every layer mixes in float RGB through maskedmerge and mergeplanes;
    // no 8-bit overlay or alphamerge format step sits between layers.
    expect(filter).not.toContain('overlay=');
    expect(filter).not.toContain('alphamerge');
    expect(filter.match(/maskedmerge/gu)?.length).toBe(4);
    expect(filter.match(/mergeplanes/gu)?.length).toBe(8);
    expect(filter).not.toMatch(/format=gbrp(?!f32le)/u);
    expect(filter.match(/format=yuv420p/gu)?.length).toBe(1);
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph.endsWith('format=yuv420p[out]')).toBe(true);
    expect(filter.match(/setpts=PTS-STARTPTS/gu)?.length).toBe(7);
    expect(filter).toContain('format=gray');
    expect(filter).toContain('gbrapf32le');
    expect(args[args.indexOf('-crf') + 1]).toBe(String(COMPOSITE_VIDEO_CRF));
    expect(args[args.indexOf('-frames:v') + 1]).toBe('30');
    expect(args).toContain('1.000000');
    expect(args[args.length - 1]).toBe('/media/out.mp4');
  });

  it('caps the 4K input decoder and the encoder with -threads 2 in the right positions', () => {
    for (const basePath of ['/media/base.mp4', '/media/base.png']) {
      const args = buildCompositeArgs({
        basePath,
        outputPath: '/media/out.mp4',
        matteRanges: [],
        frameCount: 10,
        frameRate: { num: 30, den: 1 },
        inputWidth: 3840,
        inputHeight: 2160,
      });
      const threadPositions = args
        .map((arg, index) => (arg === '-threads' ? index : -1))
        .filter((index) => index >= 0);
      expect(threadPositions).toHaveLength(2);
      for (const position of threadPositions) {
        expect(args.slice(position, position + 2)).toEqual(['-threads', '2']);
      }
      const inputPosition = args.indexOf('-i');
      expect(inputPosition).toBeGreaterThan(0);
      expect(threadPositions[0]).toBe(inputPosition - 2);
      expect(threadPositions[1]).toBe(args.length - 3);
      expect(args[args.length - 1]).toBe('/media/out.mp4');
    }
  });

  it('refuses a 4K stack that would decode more than one 4K stream in one pass', () => {
    expect(() =>
      buildCompositeArgs({
        basePath: '/media/base.mp4',
        mattePath: '/media/alpha.mp4',
        wallPath: '/media/wall.mov',
        outputPath: '/media/out.mp4',
        matteRanges: [{ startFrame: 0, endFrame: 10 }],
        inputWidth: 3840,
        inputHeight: 2160,
      }),
    ).toThrow(/4K streams.*one-4K-decoder budget/u);
    expect(() =>
      buildCompositeArgs({
        basePath: '/media/base.mp4',
        frontPath: '/media/front.png',
        outputPath: '/media/out.mp4',
        matteRanges: [],
        inputWidth: 3840,
        inputHeight: 2160,
      }),
    ).toThrow(/4K streams.*one-4K-decoder budget/u);
  });

  it('builds a base-only pass with no matte and loops a still layer', () => {
    const args = buildCompositeArgs({
      personPath: '/media/base.mp4',
      frontPath: '/media/front.png',
      outputPath: '/media/out.mp4',
      matteRanges: [],
    });
    expect(args.join(' ')).not.toContain('geq=');
    expect(args).toContain('-loop');
    expect(args).toContain('-i');
    expect(args).toContain('/media/front.png');
    expect(args).toContain('0:a?');
  });

  it('refuses a missing base and a behind layer without its matte', () => {
    expect(() => buildCompositeArgs({ outputPath: '/media/out.mp4', matteRanges: [] })).toThrow(
      'base video path',
    );
    expect(() =>
      buildCompositeArgs({
        basePath: '/media/base.mp4',
        wallPath: '/media/wall.mov',
        outputPath: '/media/out.mp4',
        matteRanges: [],
      }),
    ).toThrow('person matte');
  });
});
