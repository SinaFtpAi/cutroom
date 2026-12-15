import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  InMemoryJudgeScoreStore,
  JUDGE_APPROVER_DECISIONS,
  JUDGE_MAX_SCORE,
  JUDGE_MIN_SCORE,
  JUDGE_STATIONS,
  JudgeScoreTable,
  buildJudgeBundle,
  computeJudgeAgreement,
  judgeAcceptedProblems,
  judgeRubricVersion,
  parseJudgeOutputText,
  validateJudgeOutput,
} from '../src/judge/index.js';
import type {
  JudgeAgreementReport,
  JudgeBundleInput,
  JudgeNote,
  JudgeOutput,
  JudgeProblem,
  JudgeQaFinding,
  JudgeScoreInput,
} from '../src/judge/index.js';

/** Fixtures folder holding recorded judge outputs. */
const judgeFixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'tests',
  'fixtures',
  'judge',
);

/** Fixed clock start for deterministic judge score stamps. */
const BASE_TIME = '2026-12-15T09:00:00.000Z';

/**
 * Reads one recorded fixture as UTF-8 text.
 *
 * @param name - Fixture file name under `tests/fixtures/judge`.
 * @returns The fixture text.
 */
function fixtureText(name: string): string {
  return readFileSync(join(judgeFixturesDir, name), 'utf8');
}

/**
 * Reads and parses one recorded JSON fixture.
 *
 * @param name - Fixture file name under `tests/fixtures/judge`.
 * @returns The parsed JSON value.
 */
function fixtureJson(name: string): unknown {
  return JSON.parse(fixtureText(name)) as unknown;
}

/**
 * Builds one stored judge problem.
 *
 * @param overrides - Fields to replace on the default problem.
 * @returns A valid judge problem.
 */
function sampleProblem(overrides: Partial<JudgeProblem> = {}): JudgeProblem {
  return {
    message: 'The counter covers the face.',
    startFrame: 120,
    endFrame: 150,
    rule: 'Never cover the speaker with a counter.',
    ...overrides,
  };
}

/**
 * Builds one open station note for judge bundle tests.
 *
 * @param overrides - Fields to replace on the default range note.
 * @returns A valid judge note.
 */
function sampleNote(overrides: Partial<JudgeNote> = {}): JudgeNote {
  return {
    id: 'note-range',
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    text: 'Keep the caption clear of the face.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one QA finding for judge bundle tests.
 *
 * @param overrides - Fields to replace on the default QA finding.
 * @returns A valid QA finding.
 */
function sampleQaFinding(overrides: Partial<JudgeQaFinding> = {}): JudgeQaFinding {
  return {
    code: 'CR-E7101',
    severity: 'error',
    message: 'The caption overflows the safe zone.',
    hint: 'Move the caption inside the safe zone.',
    location: { frame: 140 },
    ...overrides,
  };
}

/**
 * Builds one table for judge score tests with deterministic ids and clock.
 *
 * @returns The table and its in-memory store.
 */
function makeScoreTable(): {
  table: JudgeScoreTable;
  store: InMemoryJudgeScoreStore;
} {
  let tick = 0;
  let idCount = 0;
  const store = new InMemoryJudgeScoreStore();
  const table = new JudgeScoreTable({
    store,
    now: () => new Date(Date.parse(BASE_TIME) + tick++ * 1000),
    idFactory: () => {
      idCount += 1;
      return `judge-score-${String(idCount)}`;
    },
  });
  return { table, store };
}

/**
 * Builds one valid score input.
 *
 * @param overrides - Fields to replace on the default score input.
 * @returns The score input.
 */
function scoreInput(overrides: Partial<JudgeScoreInput> = {}): JudgeScoreInput {
  return {
    formatId: 'format-1',
    station: 'captions',
    stationId: 'station-1',
    versionId: 'version-2',
    rubricVersion: 'rubric-v1',
    score: 8.5,
    problems: [sampleProblem()],
    ...overrides,
  };
}

describe('judge vocabularies (P13.02)', () => {
  it('scores the four judged stations and accepts approver decisions', () => {
    expect(JUDGE_STATIONS).toEqual(['look', 'captions', 'graphics-sound', 'final']);
    expect(JUDGE_APPROVER_DECISIONS).toEqual([
      'approve',
      'request-changes',
      'redo',
      'direct-change',
    ]);
    expect(JUDGE_MIN_SCORE).toBe(0);
    expect(JUDGE_MAX_SCORE).toBe(10);
  });
});

describe('judge output schema (P13.02)', () => {
  it('validates the recorded clean and flagged judge outputs', () => {
    const clean = validateJudgeOutput(fixtureJson('clean-captions.json'));
    expect(clean).toEqual({
      ok: true,
      value: { score: 9, problems: [] },
    });

    const flagged = validateJudgeOutput(fixtureJson('flagged-graphics.json'));
    expect(flagged.ok).toBe(true);
    if (!flagged.ok) {
      throw new Error('expected the recorded flagged output to validate');
    }
    expect(flagged.value.score).toBe(6.5);
    expect(flagged.value.problems).toEqual([
      {
        message: "The counter covers the speaker's face.",
        startFrame: 120,
        endFrame: 150,
        rule: "Never cover the speaker's face with a counter.",
      },
      {
        message: 'The caption is wider than the safe zone.',
        startFrame: 240,
        endFrame: 300,
        rule: 'Keep captions inside the safe zone.',
      },
    ]);
  });

  it('parses a recorded fenced final message around the JSON object', () => {
    const parsed = parseJudgeOutputText(fixtureText('fenced-captions.txt'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error('expected the fenced recorded output to validate');
    }
    expect(parsed.value).toEqual({
      score: 8,
      problems: [
        {
          message: 'The caption is unreadable on the bright wall.',
          startFrame: 30,
          endFrame: 45,
          rule: 'Use readable caption contrast.',
        },
      ],
    });
  });

  it('skips a non-JSON fence before the fenced JSON block', () => {
    const text = [
      'Notes from the judge:',
      '```text',
      'The counter covers the face.',
      '```',
      '```json',
      '{"score": 7, "problems": []}',
      '```',
    ].join('\n');
    expect(parseJudgeOutputText(text)).toEqual({
      ok: true,
      value: { score: 7, problems: [] },
    });
  });

  it('accepts a JSON fence with a space before the language tag', () => {
    const text = 'Here is the result.\n\n``` json\n{"score": 9, "problems": []}\n```';
    expect(parseJudgeOutputText(text)).toEqual({
      ok: true,
      value: { score: 9, problems: [] },
    });
  });

  it('tries each JSON fence until one parses', () => {
    const text = [
      'First attempt:',
      '```json',
      '{not valid json}',
      '```',
      'Corrected:',
      '```JSON',
      '{"score": 6, "problems": []}',
      '```',
    ].join('\n');
    expect(parseJudgeOutputText(text)).toEqual({
      ok: true,
      value: { score: 6, problems: [] },
    });
  });

  it('accepts the score boundaries and rejects non-JSON text', () => {
    expect(validateJudgeOutput({ score: 0, problems: [] })).toEqual({
      ok: true,
      value: { score: 0, problems: [] },
    });
    expect(validateJudgeOutput({ score: 10, problems: [] })).toEqual({
      ok: true,
      value: { score: 10, problems: [] },
    });
    const notJson = parseJudgeOutputText('The draft looks good to me.');
    expect(notJson.ok).toBe(false);
    if (notJson.ok) {
      throw new Error('expected plain prose to fail parsing');
    }
    expect(notJson.issues).toEqual([
      { path: '$', message: 'The judge final message is not valid JSON.' },
    ]);
  });

  it('collects every schema issue with its path', () => {
    const invalid = validateJudgeOutput({
      score: 12,
      extra: true,
      problems: [
        {
          message: '   ',
          startFrame: 1.5,
          endFrame: 1,
          rule: '',
          extra: true,
        },
        'not-an-object',
      ],
    });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) {
      throw new Error('expected the invalid output to fail validation');
    }
    const paths = invalid.issues.map((issue) => issue.path);
    expect(paths).toEqual([
      'extra',
      'score',
      'problems[0].extra',
      'problems[0].message',
      'problems[0].startFrame',
      'problems[0].endFrame',
      'problems[0].rule',
      'problems[1]',
    ]);
    expect(invalid.issues[0]?.message).toContain('Unknown key');
  });

  it('rejects missing problems, unknown keys and invalid score values', () => {
    const missingProblems = validateJudgeOutput({ score: 7 });
    expect(missingProblems.ok).toBe(false);
    if (!missingProblems.ok) {
      expect(missingProblems.issues).toEqual([
        { path: 'problems', message: 'problems must be an array.' },
      ]);
    }
    const nonFinite = validateJudgeOutput({ score: Number.NaN, problems: [] });
    expect(nonFinite.ok).toBe(false);
    if (!nonFinite.ok) {
      expect(nonFinite.issues[0]?.message).toContain('between 0 and 10');
    }
    const notObject = validateJudgeOutput('score: 9');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.issues).toEqual([
        { path: '$', message: 'The judge output must be a JSON object.' },
      ]);
    }
  });

  it('treats only a problem-free output as accepted', () => {
    const clean: JudgeOutput = { score: 9, problems: [] };
    expect(judgeAcceptedProblems(clean.problems)).toBe(true);
    expect(judgeAcceptedProblems([sampleProblem()])).toBe(false);
  });
});

describe('judge bundle (P13.02)', () => {
  it('derives a stable rubric version from the playbook and rubric', () => {
    const first = judgeRubricVersion('# Playbook\n', 'Keep text inside the safe zone.');
    const same = judgeRubricVersion('# Playbook\n', 'Keep text inside the safe zone.');
    const otherPlaybook = judgeRubricVersion(
      '# Playbook\n\nNew rule.\n',
      'Keep text inside the safe zone.',
    );
    const otherRubric = judgeRubricVersion('# Playbook\n', 'Never cover faces.');
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(same).toBe(first);
    expect(otherPlaybook).not.toBe(first);
    expect(otherRubric).not.toBe(first);
  });

  it('builds a deterministic prompt with stills, notes, QA reports and rubric', () => {
    const rubricText = 'Score harshly on clipped captions.';
    const playbookText = '## captions\n\nKeep caption words short.\n';
    const resolvedNote = sampleNote({
      id: 'note-resolved',
      text: 'Already fixed wording.',
      resolvedByVersionId: 'version-2',
      createdAt: '2026-12-01T09:00:00.000Z',
    });
    const frameNote = sampleNote({
      id: 'note-anchor',
      scope: 'frame',
      startFrame: 150,
      endFrame: undefined,
      text: 'This anchor frame shows the overlap.',
      createdAt: '2026-12-01T11:00:00.000Z',
    });
    const captionNote = sampleNote({
      id: 'note-caption',
      scope: 'caption',
      startFrame: undefined,
      endFrame: undefined,
      ref: 'L01',
      text: 'Caption L01 is too long.',
      createdAt: '2026-12-01T12:00:00.000Z',
    });
    const input: JudgeBundleInput = {
      editId: 'edit-1',
      stationId: 'station-1',
      station: 'captions',
      versionId: 'version-2',
      playbookText,
      rubricText,
      notes: [resolvedNote, frameNote, sampleNote(), captionNote],
      stills: [
        { name: 'cut-2.png', data: 'second', startFrame: 240, endFrame: 300 },
        { name: 'cut-1.png', data: 'first', startFrame: 120, endFrame: 240 },
      ],
      qaFindings: [
        sampleQaFinding(),
        sampleQaFinding({
          code: 'CR-W2103',
          severity: 'warning',
          message: 'A caption is long.',
          hint: 'Split it.',
          location: { frame: 30 },
        }),
      ],
    };
    const bundle = buildJudgeBundle(input);
    expect(bundle.rubricVersion).toBe(judgeRubricVersion(playbookText, rubricText));
    expect(bundle.notes.map((note) => note.id)).toEqual([
      'note-range',
      'note-anchor',
      'note-caption',
    ]);
    expect(bundle.stills.map((still) => still.name)).toEqual(['cut-1.png', 'cut-2.png']);
    expect(bundle.stills[0]?.data).toBe('first');
    expect(bundle.qaFindings.map((item) => item.code)).toEqual(['CR-W2103', 'CR-E7101']);
    expect(bundle.promptText).toContain('Station: captions');
    expect(bundle.promptText).toContain(rubricText);
    expect(bundle.promptText).toContain('Keep caption words short.');
    expect(bundle.promptText).toContain('cut-1.png: frames 120 to 240');
    expect(bundle.promptText).toContain('cut-2.png: frames 240 to 300');
    expect(bundle.promptText).toContain(
      'note-range (range, frames 120 to 240): Keep the caption clear of the face.',
    );
    expect(bundle.promptText).toContain(
      'note-anchor (anchor frame 150): This anchor frame shows the overlap.',
    );
    expect(bundle.promptText).toContain('note-caption (caption L01): Caption L01 is too long.');
    expect(bundle.promptText).not.toContain('Already fixed wording.');
    expect(bundle.promptText).toContain(
      '[warning] CR-W2103 at frame 30: A caption is long. Hint: Split it.',
    );
    expect(bundle.promptText).toContain(
      '[error] CR-E7101 at frame 140: The caption overflows the safe zone.',
    );
    expect(bundle.promptText).toContain('"startFrame"');
    expect(bundle.promptText).toContain('"endFrame"');
    expect(bundle.promptText).toContain('"rule"');
    expect(bundle.promptText).not.toMatch(/[\u2013\u2014]/u);
  });

  it('uses an explicit rubric version and handles an empty bundle', () => {
    const bundle = buildJudgeBundle({
      editId: 'edit-2',
      stationId: 'station-2',
      station: 'final',
      versionId: 'version-final',
      playbookText: '# Playbook\n',
      rubricText: '',
      rubricVersion: 'rubric-v7',
    });
    expect(bundle.rubricVersion).toBe('rubric-v7');
    expect(bundle.notes).toEqual([]);
    expect(bundle.stills).toEqual([]);
    expect(bundle.qaFindings).toEqual([]);
    expect(bundle.promptText).toContain('(none)');
  });
});

describe('judge_scores table (P13.02)', () => {
  it('stores a score row with the frozen judge_scores columns', async () => {
    const { table } = makeScoreTable();
    const problem = sampleProblem();
    const stored = await table.recordScore(scoreInput({ problems: [problem] }));
    problem.message = 'Mutated after storing.';
    expect(stored).toEqual({
      id: 'judge-score-1',
      stationId: 'station-1',
      versionId: 'version-2',
      rubricVersion: 'rubric-v1',
      score: 8.5,
      problems: [sampleProblem()],
      agreedWithApprover: null,
      createdAt: BASE_TIME,
    });
    expect(await table.list()).toEqual([stored]);
  });

  it('sets agreed_with_approver when the approver decides the judged version', async () => {
    const { table } = makeScoreTable();
    const flagged = await table.recordScore(scoreInput());
    const clean = await table.recordScore(
      scoreInput({ stationId: 'station-2', versionId: 'version-3', score: 9, problems: [] }),
    );
    const otherVersion = await table.recordScore(
      scoreInput({ stationId: 'station-1', versionId: 'version-1', problems: [] }),
    );

    const updated = await table.recordApproverDecision({
      stationId: 'station-1',
      versionId: 'version-2',
      decision: 'request-changes',
    });
    expect(updated.map((row) => row.id)).toEqual([flagged.id]);
    expect(updated[0]?.agreedWithApprover).toBe(true);

    const cleanApproved = await table.recordApproverDecision({
      stationId: 'station-2',
      versionId: 'version-3',
      decision: 'approve',
    });
    expect(cleanApproved[0]?.agreedWithApprover).toBe(true);
    const again = await table.recordApproverDecision({
      stationId: 'station-2',
      versionId: 'version-3',
      decision: 'redo',
    });
    expect(again).toEqual([]);
    expect(clean.agreedWithApprover).toBeNull();
    expect(otherVersion.agreedWithApprover).toBeNull();
    expect(
      await table.recordApproverDecision({
        stationId: 'missing',
        versionId: 'missing',
        decision: 'approve',
      }),
    ).toEqual([]);

    const rows = await table.list();
    expect(rows.find((row) => row.id === otherVersion.id)?.agreedWithApprover).toBeNull();
  });

  it('marks a judge flag as disagreeing with an approval and a clean score as disagreeing with changes', async () => {
    const { table } = makeScoreTable();
    const flagged = await table.recordScore(scoreInput());
    const clean = await table.recordScore(
      scoreInput({ stationId: 'station-2', versionId: 'version-3', problems: [] }),
    );
    const approvedFlagged = await table.recordApproverDecision({
      stationId: 'station-1',
      versionId: 'version-2',
      decision: 'approve',
    });
    const changedClean = await table.recordApproverDecision({
      stationId: 'station-2',
      versionId: 'version-3',
      decision: 'direct-change',
    });
    expect(approvedFlagged[0]).toMatchObject({ id: flagged.id, agreedWithApprover: false });
    expect(changedClean[0]).toMatchObject({ id: clean.id, agreedWithApprover: false });
  });

  it('keeps in-memory rows isolated and reports an unknown update as undefined', async () => {
    const { table, store } = makeScoreTable();
    await table.recordScore(scoreInput({ problems: [] }));
    const listed = await store.list();
    listed.pop();
    expect(await table.list()).toHaveLength(1);
    await expect(store.updateAgreement('missing', true)).resolves.toBeUndefined();
  });
});

describe('judge agreement rate (P13.02)', () => {
  it('returns empty rates that display n/a when no decision is seeded', () => {
    const report = computeJudgeAgreement([]);
    expect(report).toEqual({
      overall: { total: 0, agreed: 0, disagreed: 0, rate: null, display: 'n/a' },
      byFormat: {},
      byStation: {},
      byFormatStation: {},
    });
  });

  it('computes overall, per format and per station rates on 20 seeded past decisions', async () => {
    const { table } = makeScoreTable();
    const stations = ['look', 'captions', 'final'] as const;
    const changedIndexes = new Set([0, 1, 5, 10]);
    for (let index = 0; index < 20; index += 1) {
      const formatId = index < 12 ? 'format-reel' : 'format-story';
      const station = stations[index % stations.length] ?? 'captions';
      const flagged = index < 4;
      const stationId = `station-${String(index)}`;
      const versionId = `version-${String(index)}`;
      await table.recordScore({
        formatId,
        station,
        stationId,
        versionId,
        rubricVersion: 'rubric-v1',
        score: flagged ? 5 : 9,
        problems: flagged ? [sampleProblem()] : [],
      });
      await table.recordApproverDecision({
        stationId,
        versionId,
        decision: changedIndexes.has(index) ? 'request-changes' : 'approve',
      });
    }
    // One undecided score on the same station must not change the rate.
    await table.recordScore({
      formatId: 'format-reel',
      station: 'captions',
      stationId: 'station-undecided',
      versionId: 'version-undecided',
      rubricVersion: 'rubric-v1',
      score: 9,
      problems: [],
    });

    const report: JudgeAgreementReport = await table.agreement();
    expect(report.overall).toEqual({
      total: 20,
      agreed: 16,
      disagreed: 4,
      rate: 0.8,
      display: '80%',
    });
    expect(report.byFormat['format-reel']).toEqual({
      total: 12,
      agreed: 8,
      disagreed: 4,
      rate: 8 / 12,
      display: '67%',
    });
    expect(report.byFormat['format-story']).toEqual({
      total: 8,
      agreed: 8,
      disagreed: 0,
      rate: 1,
      display: '100%',
    });
    expect(Object.keys(report.byFormat)).toEqual(['format-reel', 'format-story']);
    expect(report.byStation.look).toEqual({
      total: 7,
      agreed: 6,
      disagreed: 1,
      rate: 6 / 7,
      display: '86%',
    });
    expect(report.byStation.captions).toEqual({
      total: 7,
      agreed: 6,
      disagreed: 1,
      rate: 6 / 7,
      display: '86%',
    });
    expect(report.byStation.final).toEqual({
      total: 6,
      agreed: 4,
      disagreed: 2,
      rate: 4 / 6,
      display: '67%',
    });
    expect(report.byFormatStation['format-reel']?.captions).toEqual({
      total: 4,
      agreed: 3,
      disagreed: 1,
      rate: 0.75,
      display: '75%',
    });
    expect(Object.keys(report.byFormatStation)).toEqual(['format-reel', 'format-story']);
  });

  it('computes the same report from explicit samples', () => {
    const report = computeJudgeAgreement([
      { formatId: 'format-a', station: 'captions', agreedWithApprover: true },
      { formatId: 'format-a', station: 'captions', agreedWithApprover: false },
      { formatId: 'format-b', station: 'final', agreedWithApprover: true },
    ]);
    expect(report.overall.display).toBe('67%');
    expect(report.byFormat['format-a']?.display).toBe('50%');
    expect(report.byStation.captions?.display).toBe('50%');
    expect(report.byStation.final?.display).toBe('100%');
  });
});
