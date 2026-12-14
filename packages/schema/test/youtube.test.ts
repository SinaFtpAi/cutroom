import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import type { Edit } from '../src/index.js';
import {
  ChapterSchema,
  EditSchema,
  PresetSchema,
  YoutubePresetSchema,
  loadYamlWithSchema,
} from '../src/index.js';

/**
 * Tests for the YouTube kind (task P14.01, feature F-140): `kind:
 * youtube` edits may carry chapters on the output timeline, and the
 * additive preset `youtube:` section carries the chapter toggle and
 * the thumbnail size and time. The built-in base preset must validate
 * and resolve to the 16:9 delivery profile with the youtube safe zone.
 */
const presetsDirectory = fileURLToPath(new URL('../../../presets/', import.meta.url));

/**
 * A minimal valid YouTube edit with two chapters.
 */
const youtubeEdit: Edit = {
  version: 1,
  kind: 'youtube',
  preset: 'demo/youtube',
  title: 'Ten minute demo',
  sources: [{ id: 'A', path: 'footage/demo.mp4' }],
  segments: [{ id: 'L01', source: 'A', in: 0, out: 600 }],
  chapters: [
    { title: 'Intro', at: 0 },
    { title: 'Middle', at: 60 },
  ],
};

describe('YouTube edit kind', () => {
  it('accepts kind youtube with chapters', () => {
    const parsed = EditSchema.parse(youtubeEdit);
    expect(parsed.kind).toBe('youtube');
    expect(parsed.chapters).toEqual([
      { title: 'Intro', at: 0 },
      { title: 'Middle', at: 60 },
    ]);
  });

  it.each(['reel', 'story'] as const)('rejects chapters on a %s edit', (kind) => {
    const result = EditSchema.safeParse({ ...youtubeEdit, kind });
    expect(result.error?.issues).toEqual([expect.objectContaining({ path: ['chapters'] })]);
  });

  it('parses one chapter on its own', () => {
    expect(ChapterSchema.parse({ title: 'Start', at: 0 })).toEqual({ title: 'Start', at: 0 });
  });

  it('rejects chapters whose first chapter does not start at zero', () => {
    expect(() =>
      EditSchema.parse({ ...youtubeEdit, chapters: [{ title: 'Late', at: 5 }] }),
    ).toThrow(ZodError);
  });

  it('rejects chapters that do not strictly increase', () => {
    expect(() =>
      EditSchema.parse({
        ...youtubeEdit,
        chapters: [
          { title: 'One', at: 0 },
          { title: 'Two', at: 0 },
        ],
      }),
    ).toThrow(ZodError);
    expect(() =>
      EditSchema.parse({
        ...youtubeEdit,
        chapters: [
          { title: 'One', at: 0 },
          { title: 'Two', at: 30 },
          { title: 'Three', at: 20 },
        ],
      }),
    ).toThrow(ZodError);
  });

  it('rejects an empty chapters list and a blank title', () => {
    expect(() => EditSchema.parse({ ...youtubeEdit, chapters: [] })).toThrow(ZodError);
    expect(() => ChapterSchema.parse({ title: '  ', at: 0 })).toThrow(ZodError);
  });

  it('rejects unknown chapter keys', () => {
    expect(() => ChapterSchema.parse({ title: 'Start', at: 0, frame: 3 })).toThrow(ZodError);
  });
});

describe('YouTube preset section', () => {
  it('parses a complete youtube section', () => {
    expect(
      YoutubePresetSchema.parse({
        chapters_enabled: true,
        thumbnail_width: 1280,
        thumbnail_height: 720,
        thumbnail_at_s: 2,
      }),
    ).toEqual({
      chapters_enabled: true,
      thumbnail_width: 1280,
      thumbnail_height: 720,
      thumbnail_at_s: 2,
    });
  });

  it('rejects wrong types in the youtube section', () => {
    expect(() =>
      YoutubePresetSchema.parse({
        chapters_enabled: 'yes',
        thumbnail_width: 1280,
        thumbnail_height: 720,
        thumbnail_at_s: 2,
      }),
    ).toThrow(ZodError);
    expect(() =>
      YoutubePresetSchema.parse({
        chapters_enabled: true,
        thumbnail_width: 0,
        thumbnail_height: 720,
        thumbnail_at_s: 2,
      }),
    ).toThrow(ZodError);
  });

  it('accepts a preset layer that sets only part of the youtube section', () => {
    const layer = PresetSchema.parse({
      version: 1,
      extends: 'base/youtube',
      youtube: { thumbnail_at_s: 5 },
    });
    expect(layer.youtube).toEqual({ thumbnail_at_s: 5 });
  });

  it('validates the built-in base/youtube preset as a 16:9 youtube export', () => {
    const text = readFileSync(join(presetsDirectory, 'base/youtube.yaml'), 'utf8');
    expect(text.split('\n')[0]).toBe(
      '# yaml-language-server: $schema=../../schemas/preset.schema.json',
    );
    const result = loadYamlWithSchema(text, PresetSchema, {
      file: 'presets/base/youtube.yaml',
      env: {},
    });
    if (!result.ok) {
      throw new Error(`base/youtube.yaml must validate: ${JSON.stringify(result.findings)}`);
    }
    expect(result.data.format).toEqual({ width: 1920, height: 1080, fps: 30, export: 'youtube' });
    expect(result.data.graphics?.safe_zone).toBe('youtube');
    expect(result.data.youtube).toEqual({
      chapters_enabled: true,
      thumbnail_width: 1280,
      thumbnail_height: 720,
      thumbnail_at_s: 0,
    });
  });
});
