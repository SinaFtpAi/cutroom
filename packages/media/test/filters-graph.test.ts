import { describe, expect, it } from 'vitest';

// Imported from the package root on purpose: the public API must be
// re-exported from packages/media/src/index.ts (lead note for P2.03).
import {
  FilterGraph,
  audioChain,
  aformat,
  afade,
  aresample,
  asetpts,
  ass,
  atempo,
  atrim,
  acrossfade,
  asplit,
  crop,
  escapeFilterPath,
  escapeFilterValue,
  fade,
  format,
  fps,
  overlay,
  scale,
  setptsForRate,
  videoChain,
} from '../src/index.js';
import { expectFilterArgumentError } from './filter-test-helpers.js';

/**
 * Escaping, chain joining and labelled graph tests (task P2.03), including
 * full reproductions of two Studio production graphs: the Siavash story
 * final encode and the series music-bed loop chain.
 */
describe('filter escaping', () => {
  it('leaves plain tokens untouched', () => {
    expect(escapeFilterValue('bt709')).toBe('bt709');
    expect(escapeFilterValue('yuv420p')).toBe('yuv420p');
    expect(escapeFilterValue('N/(30*TB)')).toBe('N/(30*TB)');
    expect(escapeFilterValue('/tmp/plain/caps.ass')).toBe('/tmp/plain/caps.ass');
  });

  it('single-quotes values containing filtergraph specials', () => {
    expect(escapeFilterValue('gte(n,5)')).toBe("'gte(n,5)'");
    expect(escapeFilterValue('/tmp/my caps.ass')).toBe("'/tmp/my caps.ass'");
    expect(escapeFilterValue('/tmp/a:b.ass')).toBe("'/tmp/a:b.ass'");
    expect(escapeFilterValue('/tmp/semi;colon.ass')).toBe("'/tmp/semi;colon.ass'");
    expect(escapeFilterValue('/tmp/[v1]/caps.ass')).toBe("'/tmp/[v1]/caps.ass'");
  });

  it('doubles backslashes inside quoted values', () => {
    // One literal backslash in the value becomes two inside the quotes,
    // which ffmpeg reads back as one.
    expect(escapeFilterValue('/tmp/back\\slash.ass')).toBe("'/tmp/back\\\\slash.ass'");
    expect(escapeFilterPath('/tmp/back\\slash.ass')).toBe("'/tmp/back\\\\slash.ass'");
  });

  it('escapes an apostrophe in the unquoted form when no colon or backslash is present', () => {
    // ffmpeg ends a quoted section at the next apostrophe whatever
    // precedes it, so apostrophe values use the backslash form with a
    // triple-backslash apostrophe (verified against ffmpeg 8 by the
    // end-to-end test rendering ASS from a "creator's clips" folder).
    const expected = 'creator' + '\\'.repeat(3) + "'s" + '\\' + ' caps.ass';
    expect(escapeFilterValue("creator's caps.ass")).toBe(expected);
  });

  it('escapes Persian and mixed-script paths (constitution C8)', () => {
    // Persian letters, ZWNJ and Persian digits are ordinary UTF-8 for
    // ffmpeg argv and need no quoting on their own; the space in a
    // Persian or mixed-script file name still triggers quoting.
    expect(escapeFilterValue('/media/کپشن.ass')).toBe('/media/کپشن.ass');
    expect(escapeFilterPath('/media/فونت‌ها/caps.ass')).toBe('/media/فونت‌ها/caps.ass');
    expect(escapeFilterValue('/media/کپشن فارسی ۱۴۰۰.ass')).toBe("'/media/کپشن فارسی ۱۴۰۰.ass'");
    expect(escapeFilterValue('/media/my کپشن 1400.ass')).toBe("'/media/my کپشن 1400.ass'");
  });

  it('rejects values ffmpeg cannot represent: apostrophe with colon or backslash, and control chars', () => {
    expectFilterArgumentError(() => escapeFilterValue("C:/creator's/caps.ass"));
    expectFilterArgumentError(() => escapeFilterValue("back\\slash's.ass"));
    expectFilterArgumentError(() => escapeFilterValue('line\nbreak.ass'));
  });
});

describe('filter chains', () => {
  it('joins video builders into one -vf chain in order', () => {
    // The Siavash punch-in segment chain in build.py, as one -vf value.
    expect(
      videoChain(
        crop({ width: 'iw/1.5', height: 'ih/1.5', x: '(iw-ow)/2', y: '(ih-oh)*0.42' }),
        scale({ width: 1080, height: 1920 }),
        format('yuv420p'),
        fps(30),
      ),
    ).toBe(
      'crop=iw/1.5:ih/1.5:(iw-ow)/2:(ih-oh)*0.42,' +
        'scale=1080:1920:flags=lanczos,format=yuv420p,fps=30',
    );
    expect(videoChain(format('gray'))).toBe('format=gray');
  });

  it('joins audio builders into one -af chain in order', () => {
    // The Siavash segment audio chain in build.py, as one -af value.
    expect(
      audioChain(
        atrim({ startSeconds: 0, endSeconds: 2 }),
        asetpts('PTS-STARTPTS'),
        afade({ type: 'in', startTimeSeconds: 0, durationSeconds: 0.05 }),
        aresample(48000),
      ),
    ).toBe('atrim=start=0:end=2,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.05,aresample=48000');
    // A chained atempo factor stays one comma fragment inside the chain.
    expect(audioChain(atempo(4), aresample(48000))).toBe('atempo=2,atempo=2,aresample=48000');
  });

  it('rejects empty video and audio chains with CR-E3003', () => {
    expectFilterArgumentError(() => videoChain());
    expectFilterArgumentError(() => audioChain());
    expectFilterArgumentError(() => videoChain(''));
    expectFilterArgumentError(() => audioChain(''));
  });
});

describe('FilterGraph', () => {
  it('assigns automatic pad names and joins chains with labels', () => {
    const graph = new FilterGraph();
    const scaled = graph.chain(['0:v'], [scale({ width: 64, height: 36 }), format('yuv420p')]);
    expect(scaled).toBe('p0');
    const cropped = graph.chain([scaled], [crop({ width: 32, height: 18 })], 'vout');
    expect(cropped).toBe('vout');
    expect(graph.toString()).toBe(
      '[0:v]scale=64:36:flags=lanczos,format=yuv420p[p0];[p0]crop=32:18[vout]',
    );
  });

  it('accepts bracketed pad specs and multi-output chains for split filters', () => {
    const graph = new FilterGraph();
    const outputs = graph.chain(['[0:a]'], [asplit(2), atempo(1)], ['left', 'right']);
    expect(outputs).toEqual(['left', 'right']);
    expect(graph.toString()).toBe('[0:a]asplit=2,atempo=1[left][right]');
  });

  it('skips taken labels when minting automatic pads', () => {
    const graph = new FilterGraph();
    graph.chain(['0:v'], [format('gray')], 'p0');
    expect(graph.chain(['p0'], [format('rgb24')])).toBe('p1');
  });

  it('rejects duplicate labels, bad labels, empty chains and an empty graph', () => {
    const graph = new FilterGraph();
    graph.chain(['0:v'], [format('gray')], 'vout');
    expectFilterArgumentError(() => graph.chain(['vout'], [format('rgb24')], 'vout'));
    expectFilterArgumentError(() => graph.chain(['vout'], [format('rgb24')], '0:v'));
    expectFilterArgumentError(() => graph.chain(['vout'], []));
    expectFilterArgumentError(() => new FilterGraph().toString());
  });

  it('does not mutate graph state when a multi-output chain is rejected', () => {
    const graph = new FilterGraph();
    // Duplicate within the list, a bad shape in second position, and a
    // label already claimed by an earlier chain must each leave the
    // graph untouched: the first label stays available afterwards.
    expectFilterArgumentError(() => graph.chain(['0:a'], [asplit(2)], ['left', 'left']));
    expectFilterArgumentError(() => graph.chain(['0:a'], [asplit(2)], ['left', '0:v']));
    graph.chain(['0:v'], [format('gray')], 'taken');
    expectFilterArgumentError(() => graph.chain(['0:a'], [asplit(2)], ['left', 'taken']));
    const outputs = graph.chain(['0:a'], [asplit(2)], ['left', 'right']);
    expect(outputs).toEqual(['left', 'right']);
    expect(graph.toString()).toBe('[0:v]format=gray[taken];[0:a]asplit=2[left][right]');
  });

  it('reproduces the Siavash final encode graph', () => {
    // creators/siavash/stories/01-first-story/edit/build.py final_encode
    const graph = new FilterGraph();
    graph.chain(
      ['1:v'],
      [
        format('rgba'),
        fade({ type: 'in', startTimeSeconds: 12.5, durationSeconds: 0.4, alpha: true }),
        fade({ type: 'out', startTimeSeconds: 19.6, durationSeconds: 0.4, alpha: true }),
      ],
      'card',
    );
    const overlaid = graph.chain(
      ['0:v', 'card'],
      [
        overlay({
          x: '(W-w)/2',
          y: 360,
          shortest: true,
          enable: 'between(t,12.50,20.00)',
        }),
      ],
      'overlaid',
    );
    graph.chain(
      [overlaid],
      [ass({ filename: '/edit/captions.ass', fontsDir: '/assets/fonts' })],
      'vout',
    );
    expect(graph.toString()).toBe(
      '[1:v]format=rgba,fade=t=in:st=12.5:d=0.4:alpha=1,fade=t=out:st=19.6:d=0.4:alpha=1[card];' +
        "[0:v][card]overlay=x=(W-w)/2:y=360:shortest=1:enable='between(t,12.50,20.00)'[overlaid];" +
        '[overlaid]ass=/edit/captions.ass:fontsdir=/assets/fonts[vout]',
    );
  });

  it('reproduces the kit music-bed loop chain', () => {
    // creators/sina/series/production-ready/assets/kit/music.py
    const graph = new FilterGraph();
    const splits = graph.chain(
      ['0:a'],
      [
        atrim({ startSeconds: 12.657, endSeconds: 38.081 }),
        asetpts('PTS-STARTPTS'),
        aresample(48000),
        aformat({ channelLayouts: ['stereo'] }),
        atempo(1.02),
        asplit(2),
      ],
      ['s0', 's1'],
    );
    const joined = graph.chain(
      splits,
      [acrossfade({ durationSeconds: 0.01, curve1: 'tri', curve2: 'tri' })],
      'c1',
    );
    graph.chain(
      [joined],
      [
        atrim({ endSeconds: 30 }),
        afade({ type: 'out', startTimeSeconds: 29.996, durationSeconds: 0.004 }),
      ],
      'out',
    );
    expect(graph.toString()).toBe(
      '[0:a]atrim=start=12.657:end=38.081,asetpts=PTS-STARTPTS,aresample=48000,' +
        'aformat=channel_layouts=stereo,atempo=1.02,asplit=2[s0][s1];' +
        '[s0][s1]acrossfade=d=0.01:c1=tri:c2=tri[c1];' +
        '[c1]atrim=end=30,afade=t=out:st=29.996:d=0.004[out]',
    );
  });

  it('builds a frame-exact setpts chain at a rational rate', () => {
    const graph = new FilterGraph();
    graph.chain(['0:v'], [fps(30), setptsForRate({ num: 30, den: 1 }), format('yuv420p')], 'vout');
    expect(graph.toString()).toBe('[0:v]fps=30,setpts=N/(30*TB),format=yuv420p[vout]');
  });
});
