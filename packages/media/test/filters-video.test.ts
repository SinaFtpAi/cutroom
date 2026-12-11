import { describe, expect, it } from 'vitest';

import {
  ass,
  crop,
  eq,
  fade,
  format,
  fps,
  lut3d,
  pad,
  scale,
  select,
  sendcmd,
  setsar,
  setparams,
  setpts,
  setptsForRate,
  split,
  subtitles,
  trim,
  unsharp,
} from '../src/filters/index.js';
import { expectFilterArgumentError } from './filter-test-helpers.js';

/**
 * Golden strings for the video filter builders (task P2.03). Several
 * goldens reproduce the exact filter text Studio's kit scripts and the
 * Siavash story build already run in production.
 */
describe('video filter builders', () => {
  it('builds trim from seconds and from frames', () => {
    expect(trim({ startSeconds: 1.5, endSeconds: 4 })).toBe('trim=start=1.5:end=4');
    expect(trim({ startFrame: 30, endFrame: 60 })).toBe('trim=start_frame=30:end_frame=60');
    expect(trim({ endSeconds: 2 })).toBe('trim=end=2');
  });

  it('rejects trim without bounds or with end at or before start', () => {
    expectFilterArgumentError(() => trim({}));
    expectFilterArgumentError(() => trim({ startSeconds: 4, endSeconds: 4 }));
    expectFilterArgumentError(() => trim({ startSeconds: -1 }));
  });

  it('builds setpts from an expression and from a rate', () => {
    expect(setpts('N/(30*TB)')).toBe('setpts=N/(30*TB)');
    expect(setptsForRate({ num: 30, den: 1 })).toBe('setpts=N/(30*TB)');
    expect(setptsForRate({ num: 30000, den: 1001 })).toBe('setpts=N/((30000/1001)*TB)');
  });

  it('rejects empty setpts expressions and invalid rates', () => {
    expectFilterArgumentError(() => setpts(''));
    expectFilterArgumentError(() => setptsForRate({ num: 0, den: 1 }));
    expectFilterArgumentError(() => setptsForRate({ num: 29.97, den: 1 }));
  });

  it('builds setsar square pixels by default and ratios on request', () => {
    // Square pixels are the punch concat contract (task P3.08 fix
    // round): branches scaled from crops of different aspect must
    // still share one SAR or ffmpeg's concat refuses them.
    expect(setsar()).toBe('setsar=1');
    expect(setsar(1)).toBe('setsar=1');
    expect(setsar('4/3')).toBe('setsar=4/3');
    expect(setsar(1.5)).toBe('setsar=1.5');
  });

  it('rejects setsar ratios ffmpeg would not parse', () => {
    expectFilterArgumentError(() => setsar(0));
    expectFilterArgumentError(() => setsar(-1));
    expectFilterArgumentError(() => setsar(''));
    expectFilterArgumentError(() => setsar('a/b'));
    expectFilterArgumentError(() => setsar('0/1'));
  });

  it('builds scale with lanczos by default', () => {
    expect(scale({ width: 1080, height: 1920 })).toBe('scale=1080:1920:flags=lanczos');
    expect(scale({ width: -1, height: 1920 })).toBe('scale=-1:1920:flags=lanczos');
  });

  it('builds the Studio scale forms with colour options and no dimensions', () => {
    // kit/build.py decode: scale=W:H:flags=area:in_color_matrix=bt709:in_range=tv
    expect(
      scale({
        width: 1296,
        height: 2304,
        flags: 'area',
        inColorMatrix: 'bt709',
        inRange: 'tv',
      }),
    ).toBe('scale=1296:2304:flags=area:in_color_matrix=bt709:in_range=tv');
    // kit/compose.py encoder and export_ig.sh: colour-only scale keeps size
    expect(scale({ outColorMatrix: 'bt709', outRange: 'tv' })).toBe(
      'scale=out_color_matrix=bt709:out_range=tv',
    );
  });

  it('rejects scale without any sizing or colour option and bad dimensions', () => {
    expectFilterArgumentError(() => scale({}));
    expectFilterArgumentError(() => scale({ width: 0, height: 10 }));
  });

  it('builds crop, including the Siavash punch crop expressions', () => {
    expect(crop({ width: 'iw/1.5', height: 'ih/1.5', x: '(iw-ow)/2', y: '(ih-oh)*0.42' })).toBe(
      'crop=iw/1.5:ih/1.5:(iw-ow)/2:(ih-oh)*0.42',
    );
    expect(crop({ width: 640, height: 480, x: 10, y: 20 })).toBe('crop=640:480:10:20');
    expect(crop({ width: 640, height: 480 })).toBe('crop=640:480');
  });

  it('rejects crop with non-positive numeric dimensions', () => {
    expectFilterArgumentError(() => crop({ width: 0, height: 480 }));
    expectFilterArgumentError(() => crop({ width: -1, height: 480 }));
  });

  it('builds pad with and without position and colour', () => {
    expect(pad({ width: 1080, height: 1920, x: 0, y: 0, color: 'black' })).toBe(
      'pad=1080:1920:0:0:black',
    );
    expect(pad({ width: 1280, height: 720 })).toBe('pad=1280:720');
  });

  it('builds format and rejects free-text pixel formats', () => {
    expect(format('yuv420p')).toBe('format=yuv420p');
    expect(format('gray')).toBe('format=gray');
    expectFilterArgumentError(() => format(''));
    expectFilterArgumentError(() => format('yuv 420'));
  });

  it('builds fps from a number and from a rational rate', () => {
    expect(fps(30)).toBe('fps=30');
    expect(fps({ num: 30000, den: 1001 })).toBe('fps=30000/1001');
    expectFilterArgumentError(() => fps(0));
    expectFilterArgumentError(() => fps(-30));
  });

  it('builds lut3d with an escaped path and optional interpolation', () => {
    expect(lut3d({ file: '/luts/film.cube' })).toBe('lut3d=/luts/film.cube');
    expect(lut3d({ file: '/luts/a b.cube', interpolation: 'tetrahedral' })).toBe(
      "lut3d='/luts/a b.cube':interp=tetrahedral",
    );
    expectFilterArgumentError(() => lut3d({ file: '' }));
  });

  it('builds eq from only the provided adjustments', () => {
    expect(eq({ contrast: 1.1, brightness: 0.02, saturation: 1.2 })).toBe(
      'eq=contrast=1.1:brightness=0.02:saturation=1.2',
    );
    expect(eq({ gamma: 2.2, gammaWeight: 0.5 })).toBe('eq=gamma=2.2:gamma_weight=0.5');
    expectFilterArgumentError(() => eq({}));
    expectFilterArgumentError(() => eq({ gamma: 0 }));
  });

  it('builds unsharp positional values with ffmpeg defaults', () => {
    expect(unsharp()).toBe('unsharp=5:5:1:5:5:0');
    // Siavash build.py: unsharp=5:5:0.45:5:5:0.0 (0.0 formats as 0)
    expect(unsharp({ lumaAmount: 0.45, chromaAmount: 0 })).toBe('unsharp=5:5:0.45:5:5:0');
    expectFilterArgumentError(() => unsharp({ lumaMatrixX: 4 }));
    expectFilterArgumentError(() => unsharp({ lumaAmount: 9 }));
  });

  it('builds select with the expression quoted against commas', () => {
    // kit/build.py and compose.py: select=gte(n\,START) in Python source;
    // the argv form quotes the whole expression instead of escaping commas.
    expect(select('gte(n,5)')).toBe("select='gte(n,5)'");
    expect(select('eq(n,0)')).toBe("select='eq(n,0)'");
    expectFilterArgumentError(() => select(''));
  });

  it('builds setparams in the Studio colour-tag order', () => {
    // kit/compose.py and export_ig.sh setparams chain
    expect(
      setparams({ colorPrimaries: 'bt709', colorTrc: 'bt709', colorspace: 'bt709', range: 'tv' }),
    ).toBe('setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv');
    expect(setparams({ range: 'tv' })).toBe('setparams=range=tv');
    expectFilterArgumentError(() => setparams({}));
  });

  it('builds video fade, including the Siavash card alpha fade', () => {
    expect(fade({ type: 'in', startTimeSeconds: 12.5, durationSeconds: 0.4, alpha: true })).toBe(
      'fade=t=in:st=12.5:d=0.4:alpha=1',
    );
    expect(fade({ type: 'out', durationSeconds: 1 })).toBe('fade=t=out:d=1');
    expect(fade({ type: 'in', startFrame: 0, nbFrames: 12 })).toBe('fade=t=in:s=0:n=12');
    expectFilterArgumentError(() => fade({ type: 'in' }));
  });

  it('builds split and sendcmd', () => {
    expect(split(2)).toBe('split=2');
    expect(sendcmd('/tmp/zoom.sendcmd')).toBe('sendcmd=f=/tmp/zoom.sendcmd');
    expect(sendcmd('/tmp/my zoom.sendcmd')).toBe("sendcmd=f='/tmp/my zoom.sendcmd'");
    expectFilterArgumentError(() => split(0));
  });

  it('builds subtitles and ass with fontsdir', () => {
    expect(subtitles({ filename: '/caps.ass', fontsDir: '/fonts' })).toBe(
      'subtitles=/caps.ass:fontsdir=/fonts',
    );
    // Siavash build.py: ass=CAPTIONS_PATH:fontsdir=FONTS_DIR
    expect(ass({ filename: '/edit/captions.ass', fontsDir: '/assets/fonts' })).toBe(
      'ass=/edit/captions.ass:fontsdir=/assets/fonts',
    );
    expect(ass({ filename: '/my caps.ass' })).toBe("ass='/my caps.ass'");
    // Persian and mixed-script caption paths (constitution C8): the
    // Persian file name with a space is quoted as one value, while the
    // fonts directory with a ZWNJ and no space stays bare UTF-8.
    expect(ass({ filename: '/media/کپشن فارسی.ass', fontsDir: '/media/فونت‌ها' })).toBe(
      "ass='/media/کپشن فارسی.ass':fontsdir=/media/فونت‌ها",
    );
    expect(subtitles({ filename: '/media/my کپشن ۱۴۰۰.ass' })).toBe(
      "subtitles='/media/my کپشن ۱۴۰۰.ass'",
    );
    expectFilterArgumentError(() => ass({ filename: '' }));
  });
});
