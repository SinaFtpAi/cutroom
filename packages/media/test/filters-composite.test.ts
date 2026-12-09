import { describe, expect, it } from 'vitest';

import { alphaextract, alphamerge, concat, cropScaleZoom, overlay } from '../src/filters/index.js';
import { expectFilterArgumentError } from './filter-test-helpers.js';

/**
 * Golden strings for the multi-input composite builders and the
 * zoompan-free crop-scale zoom (task P2.03).
 */
describe('composite filter builders', () => {
  it('builds overlay in the Siavash signup-card form', () => {
    // Siavash build.py: overlay=x='(W-w)/2':y=Y:shortest=1:enable='WINDOW'
    expect(
      overlay({
        x: '(W-w)/2',
        y: 720,
        shortest: true,
        enable: 'between(t,12.50,20.00)',
      }),
    ).toBe("overlay=x=(W-w)/2:y=720:shortest=1:enable='between(t,12.50,20.00)'");
    expect(overlay()).toBe('overlay');
    expect(overlay({ x: 0, y: 0 })).toBe('overlay=x=0:y=0');
  });

  it('builds alphamerge and alphaextract', () => {
    expect(alphamerge()).toBe('alphamerge');
    expect(alphamerge({ shortest: true })).toBe('alphamerge=shortest=1');
    expect(alphaextract()).toBe('alphaextract');
  });

  it('builds concat with explicit stream counts', () => {
    expect(concat({ segments: 2, videoStreams: 1, audioStreams: 1 })).toBe('concat=n=2:v=1:a=1');
    expect(concat({ segments: 3 })).toBe('concat=n=3:v=1:a=0');
    expectFilterArgumentError(() => concat({ segments: 0 }));
    expectFilterArgumentError(() => concat({ segments: 2, videoStreams: 0, audioStreams: 0 }));
  });

  it('builds a constant crop-scale zoom as crop then scale', () => {
    expect(cropScaleZoom({ zoom: 1.5, outputWidth: 1080, outputHeight: 1920 })).toBe(
      'crop=iw/1.5:ih/1.5:(iw-ow)/2:(ih-oh)/2,scale=1080:1920:flags=lanczos',
    );
  });

  it('builds a per-frame expression crop-scale zoom without zoompan', () => {
    // ffmpeg evaluates crop w/h once at stream init, so an expression
    // zoom cannot live in crop (verified live: frames stay identical).
    // The expression form scales the whole frame per frame
    // (scale eval=frame) and then crops the output window, which
    // animates a push-in with no zoompan. The end-to-end test proves
    // the pixels actually change over time from a static source.
    expect(cropScaleZoom({ zoom: '1+0.01*n', outputWidth: 640, outputHeight: 360 })).toBe(
      'scale=w=iw*(1+0.01*n):h=ih*(1+0.01*n):flags=lanczos:eval=frame,' +
        'crop=640:360:(iw-ow)/2:(ih-oh)/2',
    );
    expect(cropScaleZoom({ zoom: 'if(lte(n,10),1,2)', outputWidth: 640, outputHeight: 360 })).toBe(
      "scale=w='iw*(if(lte(n,10),1,2))':h='ih*(if(lte(n,10),1,2))':flags=lanczos:eval=frame," +
        'crop=640:360:(iw-ow)/2:(ih-oh)/2',
    );
  });

  it('builds crop-scale zoom around an explicit centre', () => {
    expect(
      cropScaleZoom({
        zoom: 2,
        outputWidth: 640,
        outputHeight: 360,
        centerX: 'iw*0.25',
        centerY: '(ih-oh)*0.42',
      }),
    ).toBe('crop=iw/2:ih/2:iw*0.25:(ih-oh)*0.42,scale=640:360:flags=lanczos');
  });

  it('rejects non-positive zoom and output sizes', () => {
    expectFilterArgumentError(() =>
      cropScaleZoom({ zoom: 0, outputWidth: 640, outputHeight: 360 }),
    );
    expectFilterArgumentError(() =>
      cropScaleZoom({ zoom: -1, outputWidth: 640, outputHeight: 360 }),
    );
    expectFilterArgumentError(() =>
      cropScaleZoom({ zoom: 1.5, outputWidth: 0, outputHeight: 360 }),
    );
  });
});
