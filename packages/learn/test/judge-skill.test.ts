import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { validateJudgeOutput } from '../src/judge/index.js';

/** Repository root, resolved from this test file (`packages/learn/test/`). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Demo format rubrics that extend the generic judge rubric. */
const DEMO_RUBRICS = [
  'demo/formats/demo-en/reel/rubric.md',
  'demo/formats/demo-en/story/rubric.md',
  'demo/formats/demo-en/youtube/rubric.md',
  'demo/formats/demo-fa/reel/rubric.md',
  'demo/formats/demo-fa/story/rubric.md',
  'demo/formats/demo-fa/youtube/rubric.md',
] as const;

/** Demo format rubrics for formats whose preset sets Persian text rules. */
const DEMO_FA_RUBRICS = DEMO_RUBRICS.filter((path) => path.includes('demo-fa'));

/**
 * Reads one repository text file.
 *
 * @param relativePath - Path from the repository root.
 * @returns The UTF-8 file text.
 */
function repoText(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

/**
 * Collapses Markdown line wraps so phrase assertions ignore line breaks.
 *
 * @param text - Markdown or prose text.
 * @returns The text with every whitespace run replaced by one space.
 */
function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

describe('judge skill (P11.19)', () => {
  it('keeps the Persian caption criterion in line with C8 and preset digits', () => {
    const rubric = repoText('skills/cutwright-judge/rubric.md');
    const rubricLine = oneLine(rubric);
    expect(rubricLine).toContain("uses the preset's digit style");
    expect(rubricLine).toContain('no thousands separator inside a Persian number');
    expect(rubricLine).toContain('isolates each Latin run');
    expect(rubricLine).toContain('one LTR run');
    expect(rubric).not.toMatch(/Persian digits/u);
    expect(rubric).not.toContain('Latin runs stay whole');
    for (const path of DEMO_FA_RUBRICS) {
      const text = repoText(path);
      expect(text).toContain("the preset's digit style");
      expect(text).not.toMatch(/Persian digits/u);
    }
  });

  it('limits evidence to stills and QA findings and anchors file-level findings', () => {
    const rubric = repoText('skills/cutwright-judge/rubric.md');
    const skill = repoText('skills/cutwright-judge/SKILL.md');
    expect(rubric).toContain('no transcript or audio');
    expect(rubric).toContain('spoken-word match is not');
    expect(rubric).toContain('file-level error finding');
    expect(rubric).toContain('earliest still');
    expect(rubric).toContain('CR-E9801');
    expect(skill).toContain('no transcript and no audio');
    expect(skill).toContain('file-level error QA finding');
    expect(skill).toContain('earliest still range');
    expect(skill).toContain('fail the output');
    expect(skill).toContain('CR-E9801');
    expect(skill).not.toContain('Captions match the spoken words');
    for (const path of DEMO_RUBRICS) {
      const text = repoText(path);
      expect(text).not.toMatch(/Captions match the spoken/u);
      expect(text).toContain('no transcript or audio');
    }
  });

  it('uses one scoring scale that accepts the clean fixture without a severity field', () => {
    const rubric = repoText('skills/cutwright-judge/rubric.md');
    const skill = repoText('skills/cutwright-judge/SKILL.md');
    expect(rubric).toContain('scores 9 or 10');
    expect(skill).toContain('scores 9 or 10');
    expect(rubric).not.toContain('no problem scores 10');
    expect(skill).not.toContain('no problem scores 10');
    expect(rubric).toContain('output has no severity field');
    expect(skill).toContain('add no severity key');
    expect(skill).not.toContain('severity and frame span');
    for (const path of DEMO_RUBRICS) {
      const text = repoText(path);
      expect(text).not.toContain('no problems scores 10');
      expect(text).toContain("generic rubric's scale");
    }

    const clean = JSON.parse(repoText('tests/fixtures/judge/clean-captions.json')) as unknown;
    expect(validateJudgeOutput(clean)).toEqual({
      ok: true,
      value: { score: 9, problems: [] },
    });

    // The output schema rejects an extra severity key, so the rubric must not
    // ask the judge to report one.
    const withSeverity = validateJudgeOutput({
      score: 8,
      problems: [
        {
          message: 'The caption overflows the safe zone.',
          startFrame: 10,
          endFrame: 20,
          rule: 'Keep captions inside the safe zone.',
          severity: 'major',
        },
      ],
    });
    expect(withSeverity.ok).toBe(false);
    if (!withSeverity.ok) {
      expect(withSeverity.issues.map((issue) => issue.path)).toContain('problems[0].severity');
    }
  });

  it('keeps the reply example score within the scale for a draft with problems', () => {
    const skill = oneLine(repoText('skills/cutwright-judge/SKILL.md'));
    const match = /Return one JSON object[^`]*`(\{[^`]+\})`/u.exec(skill);
    expect(match).not.toBeNull();
    const example = JSON.parse(match?.[1] ?? '{}') as { score: number; problems: unknown[] };
    expect(example.problems.length).toBeGreaterThan(0);
    expect(example.score).toBeLessThanOrEqual(8);
    expect(validateJudgeOutput(example)).toEqual({ ok: true, value: example });
  });
});
