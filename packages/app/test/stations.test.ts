import { describe, expect, it } from 'vitest';

import { createStationDirectChangeClient } from '../src/stations/rough-cut/api.js';
import {
  findMissingRoughCutKeys,
  roughCutCatalogues,
  roughCutEnglishMessages,
  roughCutPersianMessages,
} from '../src/stations/rough-cut/messages.js';
import {
  applyCutNudge,
  buildCutNudgeChange,
  clampNudgeFrame,
  cutsFromShots,
} from '../src/stations/rough-cut/rough-cut.js';
import {
  findMissingLookKeys,
  lookCatalogues,
  lookEnglishMessages,
  lookPersianMessages,
} from '../src/stations/look/messages.js';
import { normalizeStills, stillImageSrc, stillsAtCuts } from '../src/stations/look/look.js';
import {
  findMissingGraphicsSoundKeys,
  graphicsSoundCatalogues,
  graphicsSoundEnglishMessages,
  graphicsSoundPersianMessages,
} from '../src/stations/graphics-sound/messages.js';
import {
  buildCueToggleChange,
  cuesInRanges,
  laneAudible,
  normalizeCues,
  toggleLaneMute,
  toggleLaneSolo,
} from '../src/stations/graphics-sound/graphics-sound.js';
import type { LaneMixState } from '../src/stations/graphics-sound/types.js';

/**
 * Pure station logic (task P10.08): rough-cut cut nudges clamped
 * between neighbour cuts, stills derived at shot starts for the
 * look station, cue toggles and music/SFX mute and solo rules for
 * graphics and sound, the direct-change API envelope, and the
 * English and Persian catalogue parity of all three stations.
 */

const TOTAL = 480;

const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 240 },
  { id: 'shot-close', label: 'Close-up', startFrame: 240, endFrame: 360 },
  { id: 'shot-end', label: 'End card', startFrame: 360, endFrame: 480 },
];

describe('rough cut cuts and nudges', () => {
  it('derives one cut point per later shot start, skipping frame zero', () => {
    expect(cutsFromShots(SHOTS, TOTAL)).toEqual([
      { id: 'shot-close', frame: 240 },
      { id: 'shot-end', frame: 360 },
    ]);
  });

  it('clamps a nudge between the neighbouring cuts so shots never invert', () => {
    // Cut at 240: previous cut is the timeline start (0), next is 360.
    expect(clampNudgeFrame(241, 0, 360, TOTAL)).toBe(241);
    expect(clampNudgeFrame(400, 0, 360, TOTAL)).toBe(359);
    expect(clampNudgeFrame(0, 0, 360, TOTAL)).toBe(1);
    // Negative and fractional requests truncate to whole frames (C3).
    expect(clampNudgeFrame(-50, 0, 360, TOTAL)).toBe(1);
    expect(clampNudgeFrame(240.9, 0, 360, TOTAL)).toBe(240);
  });

  it('moves the shared boundary and keeps the neighbours untouched', () => {
    const nudged = applyCutNudge(SHOTS, 'shot-close', 241);
    expect(nudged).toEqual([
      { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 241 },
      { id: 'shot-close', label: 'Close-up', startFrame: 241, endFrame: 360 },
      { id: 'shot-end', label: 'End card', startFrame: 360, endFrame: 480 },
    ]);
    const nudgedBack = applyCutNudge(SHOTS, 'shot-close', 230);
    expect(nudgedBack[0]?.endFrame).toBe(230);
    expect(nudgedBack[1]?.startFrame).toBe(230);
  });

  it('builds the frozen cut-nudge direct change, refusing a zero move', () => {
    expect(buildCutNudgeChange('shot-close', 1)).toEqual({
      kind: 'cut-nudge',
      cut: 'shot-close',
      frames: 1,
    });
    expect(buildCutNudgeChange('shot-close', -10)).toEqual({
      kind: 'cut-nudge',
      cut: 'shot-close',
      frames: -10,
    });
    expect(buildCutNudgeChange('shot-close', 0)).toBeUndefined();
  });
});

describe('look stills at cuts', () => {
  it('derives one still per shot start including the first frame', () => {
    expect(stillsAtCuts(SHOTS, TOTAL)).toEqual([
      { id: 'still-shot-wide', frame: 0 },
      { id: 'still-shot-close', frame: 240 },
      { id: 'still-shot-end', frame: 360 },
    ]);
  });

  it('picks the before or after image, falling back to the other side', () => {
    const still = { id: 's1', frame: 240, beforeSrc: '/before.png', afterSrc: '/after.png' };
    expect(stillImageSrc(still, 'before')).toBe('/before.png');
    expect(stillImageSrc(still, 'after')).toBe('/after.png');
    expect(stillImageSrc({ id: 's2', frame: 0, afterSrc: '/a.png' }, 'before')).toBe('/a.png');
    expect(stillImageSrc({ id: 's3', frame: 0 }, 'after')).toBeUndefined();
  });

  it('normalizes stills into the timeline, sorted and deduplicated by frame', () => {
    const normalized = normalizeStills(
      [
        { id: 'late', frame: 600 },
        { id: 'first', frame: 0 },
        { id: 'dup', frame: 0 },
        { id: 'gone', frame: 480 },
      ],
      TOTAL,
    );
    expect(normalized.map((still) => still.id)).toEqual(['first', 'late']);
    expect(normalized[1]?.frame).toBe(479);
  });
});

describe('graphics and sound cues and lanes', () => {
  const CUES = [
    { id: 'cue-title', label: 'Title card', startFrame: 96, endFrame: 192, enabled: true },
    { id: 'cue-lower', label: 'Name lower', startFrame: 240, endFrame: 300, enabled: false },
    { id: 'cue-end', label: 'End card', startFrame: 360, endFrame: 480, enabled: true },
  ];

  it('normalizes cues, defaulting a missing enabled flag to shown', () => {
    const normalized = normalizeCues([{ id: 'cue-x', startFrame: 10, endFrame: 20 }], TOTAL);
    expect(normalized).toEqual([{ id: 'cue-x', startFrame: 10, endFrame: 20, enabled: true }]);
  });

  it('builds the frozen cue-toggle direct change', () => {
    expect(buildCueToggleChange('cue-title', false)).toEqual({
      kind: 'cue-toggle',
      cue: 'cue-title',
      enabled: false,
    });
  });

  it('finds the cues overlapping the changed ranges only', () => {
    expect(cuesInRanges(CUES, [{ start: 180, end: 250 }]).map((cue) => cue.id)).toEqual([
      'cue-title',
      'cue-lower',
    ]);
    expect(cuesInRanges(CUES, [])).toEqual([]);
    // End-exclusive: a range starting exactly at a cue end misses it.
    expect(cuesInRanges(CUES, [{ start: 192, end: 240 }])).toEqual([]);
  });

  it('mutes and solos lanes with solo winning over mute', () => {
    const open: LaneMixState = {
      muted: { music: false, sfx: false },
      solo: { music: false, sfx: false },
    };
    expect(laneAudible('music', open)).toBe(true);
    const musicMuted = toggleLaneMute(open, 'music');
    expect(laneAudible('music', musicMuted)).toBe(false);
    expect(laneAudible('sfx', musicMuted)).toBe(true);
    const sfxSolo = toggleLaneSolo(musicMuted, 'sfx');
    expect(laneAudible('sfx', sfxSolo)).toBe(true);
    expect(laneAudible('music', sfxSolo)).toBe(false);
    // Toggling solo back off restores the plain mute rule.
    const soloOff = toggleLaneSolo(sfxSolo, 'sfx');
    expect(laneAudible('music', soloOff)).toBe(false);
    expect(laneAudible('sfx', soloOff)).toBe(true);
    // The helpers never mutate the mix they were given.
    expect(open).toEqual({
      muted: { music: false, sfx: false },
      solo: { music: false, sfx: false },
    });
  });
});

describe('station direct-change API client', () => {
  it('posts the change to the frozen route and reads the changed ranges', async () => {
    const calls: { url?: string; body?: unknown }[] = [];
    const client = createStationDirectChangeClient({
      baseUrl: '',
      fetchFn: (url, init) => {
        calls.push({ url, body: init?.body === undefined ? undefined : JSON.parse(init.body) });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              ok: true,
              command: 'test',
              version: '0.1.0',
              durationMs: 1,
              result: { changedRanges: [{ start: 240, end: 241 }], versionId: 'v2' },
              findings: [],
            }),
        });
      },
    });
    const result = await client.directChange('station-rough-cut', {
      kind: 'cut-nudge',
      cut: 'shot-close',
      frames: 1,
    });
    expect(calls).toEqual([
      {
        url: '/api/stations/station-rough-cut/direct-change',
        body: { kind: 'cut-nudge', cut: 'shot-close', frames: 1 },
      },
    ]);
    expect(result).toEqual({ changedRanges: [{ start: 240, end: 241 }], versionId: 'v2' });
  });

  it('reads startFrame and endFrame range spellings from a tolerant reply', async () => {
    const client = createStationDirectChangeClient({
      baseUrl: '',
      fetchFn: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              ok: true,
              command: 'test',
              version: '0.1.0',
              durationMs: 1,
              result: {
                change: {
                  changedRanges: [{ startFrame: 96, endFrame: 192 }],
                },
              },
              findings: [],
            }),
        }),
    });
    const result = await client.directChange('station-graphics-sound', {
      kind: 'cue-toggle',
      cue: 'cue-title',
      enabled: false,
    });
    expect(result.changedRanges).toEqual([{ start: 96, end: 192 }]);
  });

  it('turns a network failure into an ApiError with the client finding code', async () => {
    const client = createStationDirectChangeClient({
      baseUrl: '',
      fetchFn: () => Promise.reject(new Error('offline')),
    });
    await expect(
      client.directChange('station-rough-cut', { kind: 'cut-nudge', cut: 'shot-close', frames: 1 }),
    ).rejects.toMatchObject({ findings: [{ code: 'CR-E9701' }] });
  });
});

describe('station message catalogues', () => {
  it('rough cut has the same keys in English and Persian, with no dashes', () => {
    expect(findMissingRoughCutKeys(roughCutEnglishMessages, roughCutPersianMessages)).toEqual([]);
    expect(findMissingRoughCutKeys(roughCutPersianMessages, roughCutEnglishMessages)).toEqual([]);
    expect(roughCutCatalogues.en).toBe(roughCutEnglishMessages);
    expect(roughCutCatalogues.fa).toBe(roughCutPersianMessages);
    for (const text of Object.values(roughCutPersianMessages)) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });

  it('look has the same keys in English and Persian, with no dashes', () => {
    expect(findMissingLookKeys(lookEnglishMessages, lookPersianMessages)).toEqual([]);
    expect(findMissingLookKeys(lookPersianMessages, lookEnglishMessages)).toEqual([]);
    expect(lookCatalogues.en).toBe(lookEnglishMessages);
    expect(lookCatalogues.fa).toBe(lookPersianMessages);
    for (const text of Object.values(lookPersianMessages)) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });

  it('graphics and sound has the same keys in English and Persian, with no dashes', () => {
    expect(
      findMissingGraphicsSoundKeys(graphicsSoundEnglishMessages, graphicsSoundPersianMessages),
    ).toEqual([]);
    expect(
      findMissingGraphicsSoundKeys(graphicsSoundPersianMessages, graphicsSoundEnglishMessages),
    ).toEqual([]);
    expect(graphicsSoundCatalogues.en).toBe(graphicsSoundEnglishMessages);
    expect(graphicsSoundCatalogues.fa).toBe(graphicsSoundPersianMessages);
    for (const text of Object.values(graphicsSoundPersianMessages)) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });
});
