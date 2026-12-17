import { createHash } from 'node:crypto';

import type {
  JudgeBundle,
  JudgeBundleInput,
  JudgeNote,
  JudgeQaFinding,
  JudgeStill,
} from './types.js';

/**
 * Judge bundle builder (P13.02; F-131, `plan/factory.md` section 5):
 * assembles the draft's stills at cuts, the station notes with their
 * ranges and anchors, the QA reports and the format's playbook rubric
 * into one deterministic prompt for the vision judge, and derives the
 * rubric version stored on `judge_scores`.
 */

/**
 * Derives the rubric version from the playbook and format rubric text:
 * SHA-256 hex of both parts separated by a NUL byte, so a change to
 * either text mints a new version and an unchanged rubric stays stable.
 *
 * @param playbookText - Full format playbook text.
 * @param rubricText - Format judge rubric text.
 * @returns The 64-character lowercase hex rubric version.
 */
export function judgeRubricVersion(playbookText: string, rubricText: string): string {
  return createHash('sha256').update(playbookText).update('\0').update(rubricText).digest('hex');
}

/**
 * Whether a note is open and therefore still relevant to the judge.
 *
 * @param note - Stored station note.
 * @returns True when the note was not resolved by a later version.
 */
function isOpenNote(note: JudgeNote): boolean {
  return note.resolvedByVersionId === undefined || note.resolvedByVersionId === null;
}

/**
 * Describes one note's anchor for the judge prompt: a range, a frame
 * anchor, a caption or take reference, or the whole station.
 *
 * @param note - Note to describe.
 * @returns The anchor text inside the note line.
 */
function describeNoteAnchor(note: JudgeNote): string {
  switch (note.scope) {
    case 'range':
      return note.startFrame !== undefined && note.endFrame !== undefined
        ? `range, frames ${String(note.startFrame)} to ${String(note.endFrame)}`
        : 'range';
    case 'frame':
      return note.startFrame !== undefined ? `anchor frame ${String(note.startFrame)}` : 'frame';
    case 'caption':
      return note.ref !== undefined ? `caption ${note.ref}` : 'caption';
    case 'take':
      return note.ref !== undefined ? `take ${note.ref}` : 'take';
    case 'station':
      return 'whole station';
  }
}

/**
 * Formats one note line for the judge prompt.
 *
 * @param note - Open note to format.
 * @returns One prompt line.
 */
function formatNote(note: JudgeNote): string {
  return `- ${note.id} (${describeNoteAnchor(note)}): ${note.text}`;
}

/**
 * Formats one QA finding line for the judge prompt.
 *
 * @param item - QA finding to format.
 * @returns One prompt line.
 */
function formatQaFinding(item: JudgeQaFinding): string {
  const frame =
    item.location?.frame === undefined ? '' : ` at frame ${String(item.location.frame)}`;
  const seconds =
    frame !== '' || item.location?.seconds === undefined
      ? ''
      : ` at ${String(item.location.seconds)}s`;
  const place =
    frame !== '' || seconds !== ''
      ? frame || seconds
      : item.location?.file === undefined
        ? ''
        : ` at ${item.location.file}`;
  return `- [${item.severity}] ${item.code}${place}: ${item.message} Hint: ${item.hint}`;
}

/**
 * Sorts QA findings deterministically: located frames first by frame,
 * then frameless findings, then code and message.
 *
 * @param findings - QA findings to sort.
 * @returns Sorted copies.
 */
function sortQaFindings(findings: readonly JudgeQaFinding[]): JudgeQaFinding[] {
  return [...findings]
    .map((item) => ({
      ...item,
      ...(item.location === undefined ? {} : { location: { ...item.location } }),
    }))
    .sort((left, right) => {
      const leftFrame = left.location?.frame ?? Number.POSITIVE_INFINITY;
      const rightFrame = right.location?.frame ?? Number.POSITIVE_INFINITY;
      if (leftFrame !== rightFrame) {
        return leftFrame - rightFrame;
      }
      const byCode = left.code.localeCompare(right.code);
      return byCode !== 0 ? byCode : left.message.localeCompare(right.message);
    });
}

/**
 * Builds the deterministic judge prompt text from the bundle parts.
 *
 * @param input - Validated judge bundle inputs.
 * @param rubricVersion - Rubric version stored on the score row.
 * @param notes - Sorted open notes.
 * @param stills - Sorted stills.
 * @param qaFindings - Sorted QA findings.
 * @returns Prompt text with the output contract.
 */
function buildPromptText(
  input: JudgeBundleInput,
  rubricVersion: string,
  notes: readonly JudgeNote[],
  stills: readonly JudgeStill[],
  qaFindings: readonly JudgeQaFinding[],
): string {
  const noteLines = notes.length === 0 ? ['(none)'] : notes.map(formatNote);
  const stillLines =
    stills.length === 0
      ? ['(none)']
      : stills.map(
          (still) =>
            `- ${still.name}: frames ${String(still.startFrame)} to ${String(still.endFrame)}`,
        );
  const qaLines = qaFindings.length === 0 ? ['(none)'] : qaFindings.map(formatQaFinding);
  return [
    'You are the Cutwright judge. Score this station draft against the playbook rubric,',
    'using the stills, the station notes and the QA reports.',
    'Never approve a station and never edit any file.',
    '',
    `Station: ${input.station}`,
    `Draft version: ${input.versionId}`,
    `Rubric version: ${rubricVersion}`,
    '',
    '## Playbook',
    input.playbookText.trim() === '' ? '(none)' : input.playbookText,
    '',
    '## Format rubric',
    input.rubricText.trim() === '' ? '(none)' : input.rubricText,
    '',
    '## Stills at cuts, note ranges and anchors',
    ...stillLines,
    '',
    '## Notes',
    ...noteLines,
    '',
    '## QA reports',
    ...qaLines,
    '',
    '## Output',
    'Return one JSON object with no other fields:',
    '{"score": <number from 0 to 10>, "problems": [{"message": "<what is wrong>",',
    '"startFrame": <whole frame, inclusive>, "endFrame": <whole frame, exclusive>,',
    '"rule": "<the playbook or rubric rule the draft breaks>"}]}',
    '',
  ].join('\n');
}

/**
 * Builds one judge bundle from the draft's stills, open notes, QA
 * reports and the format's playbook rubric. Ordering is deterministic:
 * notes oldest first with id tie-break, stills by name, QA findings by
 * frame and code, so the same inputs produce the same prompt and
 * rubric version (C3).
 *
 * @param input - Draft identity, stills, notes, QA reports and rubric.
 * @returns The assembled judge bundle with its prompt text.
 */
export function buildJudgeBundle(input: JudgeBundleInput): JudgeBundle {
  const rubricVersion =
    input.rubricVersion ?? judgeRubricVersion(input.playbookText, input.rubricText);
  const notes = (input.notes ?? [])
    .filter(isOpenNote)
    .map((note) => ({ ...note }))
    .sort((left, right) => {
      const byTime = (left.createdAt ?? '').localeCompare(right.createdAt ?? '');
      return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
    });
  const stills = (input.stills ?? [])
    .map((still) => ({ ...still }))
    .sort(
      (left, right) => left.name.localeCompare(right.name) || left.startFrame - right.startFrame,
    );
  const qaFindings = sortQaFindings(input.qaFindings ?? []);
  return {
    editId: input.editId,
    stationId: input.stationId,
    station: input.station,
    versionId: input.versionId,
    rubricVersion,
    playbookText: input.playbookText,
    rubricText: input.rubricText,
    notes,
    stills,
    qaFindings,
    promptText: buildPromptText(input, rubricVersion, notes, stills, qaFindings),
  };
}
